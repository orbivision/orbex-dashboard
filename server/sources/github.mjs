// GitHubSource — the workspace is a repo on GitHub, read through the API (hosted mode, ORBI-92).
//
// There is no checkout on a Netlify Function, and downloading the repo per request is out (the
// workspace this was built for carries ~48 MB of screenshots). But orbex's producers read exactly
// four things: the `.orbex-workspace` marker, projects/*/(plan|recommendation).md, BACKLOG.md and
// context/memory/*.md — plus inbox/*.md since ORBI-92. Only those are downloaded (one tree listing,
// then their text by blob sha, cached per warm instance — see fetchInputs), written to a throwaway
// directory, and the REAL producers run there with --no-gh.
// Re-implementing them here would be a second frontmatter reader that can disagree with the first.
//
// GitHub Issues come from REST instead of `gh`, and are merged in exactly as next.mjs would.
// Capture is one Contents-API commit creating inbox/<file>.md on the branch. Edit and discard are
// one commit each too, passing the blob sha the editor loaded — GitHub's own check refuses a stale
// one, which is exactly the version guard LocalSource implements by hand.
//
// Hosted shows what's PUSHED. Uncommitted work on a laptop never appears here, so `dirty` and
// `behind` are meaningless and reported as false/null; the header says "hosted".

import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildSnapshotFromProducers } from '../snapshot.mjs';
import { captureContent, captureFilename, captureItem, conflict, editedContent, gone, isInboxName, splitInbox } from '../capture.mjs';

const API = 'https://api.github.com';
const PLAN_NAMES = ['plan.md', 'recommendation.md'];

/** The files the producers read, relative to the workspace root — nothing else is downloaded. */
function isInput(rel) {
  if (rel === '.orbex-workspace' || rel === 'BACKLOG.md') return true;
  const parts = rel.split('/');
  if (parts.length === 3 && parts[0] === 'projects') return PLAN_NAMES.includes(parts[2]);
  if (parts.length === 3 && parts[0] === 'context' && parts[1] === 'memory') return parts[2].endsWith('.md');
  if (parts.length === 2 && parts[0] === 'inbox') return parts[1].endsWith('.md');
  return false;
}

/**
 * Blob texts by sha, in batches of this many per GraphQL query, a few queries at a time. One query
 * for every file's text (the first design) took 3–8 s for ~140 files / 1.7 MB and drew GitHub's
 * 504 near its ~10 s GraphQL limit; batches of 40 by sha take ~0.4 s for the lot (ORBI-92).
 */
const BLOB_BATCH = 40;
const BLOB_PARALLEL = 4;
const blobQuery = (oids) =>
  `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${oids.map((oid, i) => `b${i}: object(oid: "${oid}") { ... on Blob { text } }`).join(' ')} } }`;

export class GitHubError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

export function githubConfig(env) {
  const repo = env.ORBEX_GITHUB_REPO ?? '';
  const m = repo.match(/^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/);
  if (!m) throw new Error('ORBEX_GITHUB_REPO must be owner/name');
  if (!env.ORBEX_GITHUB_TOKEN) throw new Error('ORBEX_GITHUB_TOKEN is not set');
  const prefix = (env.ORBEX_WORKSPACE_PATH ?? '').replace(/^\/+|\/+$/g, '');
  if (prefix.split('/').includes('..')) throw new Error('ORBEX_WORKSPACE_PATH may not contain ..');
  return { owner: m[1], name: m[2], token: env.ORBEX_GITHUB_TOKEN, branch: env.ORBEX_GITHUB_BRANCH || null, prefix: prefix ? `${prefix}/` : '' };
}

export class GitHubSource {
  /**
   * @param {ReturnType<typeof githubConfig>} config
   * @param {{ orbexScripts: string, fetch?: typeof fetch, noGh?: boolean }} opts
   */
  constructor(config, { orbexScripts, fetch: fetchImpl = fetch, noGh = false }) {
    this.config = config;
    this.orbexScripts = orbexScripts;
    this.fetch = fetchImpl;
    this.noGh = noGh;
    this.kind = 'github';
    this.branch = config.branch;
    /** @type {Map<string, string | null>} blob sha → text, for this warm instance (see blobs()) */
    this.blobCache = new Map();
  }

  get name() {
    return this.config.prefix ? path.basename(this.config.prefix) : this.config.name;
  }

  async api(pathname, init = {}) {
    const res = await this.fetch(`${API}${pathname}`, {
      ...init,
      headers: {
        authorization: `Bearer ${this.config.token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'orbex-dashboard',
        ...init.headers,
      },
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new GitHubError(`GitHub ${res.status} on ${init.method ?? 'GET'} ${pathname.split('?')[0]}: ${body.message ?? res.statusText}`, res.status);
    }
    return res;
  }

  async resolveBranch() {
    if (!this.branch) {
      const repo = await (await this.api(`/repos/${this.config.owner}/${this.config.name}`)).json();
      this.branch = repo.default_branch;
    }
    return this.branch;
  }

  /**
   * The producers' inputs as { relPath: text } plus the head commit, in three cheap steps:
   *   1. the branch's head commit sha (pins the rest to one commit),
   *   2. that commit's whole tree in ONE REST call — every path and blob sha, no content (~0.4 s;
   *      walking 95 project folders through GraphQL took ~1.7 s even without content),
   *   3. the text of only the blobs this instance hasn't already seen, batched by sha.
   * A warm function therefore downloads only what changed since its last snapshot.
   */
  async fetchInputs() {
    const branch = await this.resolveBranch();
    const { owner, name, prefix: p } = this.config;
    const repo = `/repos/${owner}/${name}`;

    let oid;
    try {
      oid = (await (await this.api(`${repo}/commits/${encodeURIComponent(branch)}`, { headers: { accept: 'application/vnd.github.sha' } })).text()).trim();
    } catch (e) {
      if (e.status === 404 || e.status === 422) throw new GitHubError(`${owner}/${name} or its branch ${branch} not found, or the token can't read it`, 404);
      throw e;
    }
    const tree = await (await this.api(`${repo}/git/trees/${oid}?recursive=1`)).json();
    if (tree.truncated) throw new GitHubError(`${owner}/${name} has too many files for one tree listing`, 502);

    const wanted = new Map(); // relPath → blob sha
    const dirs = [];
    for (const e of tree.tree ?? []) {
      if (!e.path.startsWith(p)) continue;
      const rel = e.path.slice(p.length);
      if (e.type === 'tree') {
        // next.mjs reports a MISSING memory directory as an error, not as "nothing due".
        if (rel === 'context/memory' || rel === 'inbox') dirs.push(rel);
      } else if (e.type === 'blob' && isInput(rel)) {
        wanted.set(rel, e.sha);
      }
    }
    if (!wanted.has('.orbex-workspace')) throw new GitHubError(`${p}.orbex-workspace not found on ${branch} — is ORBEX_WORKSPACE_PATH right?`, 404);

    const texts = await this.blobs([...new Set(wanted.values())]);
    const files = {};
    for (const [rel, sha] of wanted) if (texts.get(sha) != null) files[rel] = texts.get(sha);
    return { files, dirs, branch, oid };
  }

  /** sha → text for these blobs, from this instance's cache where possible (null = binary). */
  async blobs(shas) {
    const cache = this.blobCache;
    const missing = shas.filter((sha) => !cache.has(sha));
    const batches = [];
    for (let i = 0; i < missing.length; i += BLOB_BATCH) batches.push(missing.slice(i, i + BLOB_BATCH));
    const run = async (batch) => {
      const out = await (await this.api('/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: blobQuery(batch), variables: { owner: this.config.owner, name: this.config.name } }),
      })).json();
      if (out.errors?.length) throw new GitHubError(`GitHub GraphQL: ${out.errors.map((e) => e.message).join('; ')}`, 502);
      batch.forEach((sha, i) => cache.set(sha, out.data?.repository?.[`b${i}`]?.text ?? null));
    };
    for (let i = 0; i < batches.length; i += BLOB_PARALLEL) await Promise.all(batches.slice(i, i + BLOB_PARALLEL).map(run));
    // Keep only what this tree uses, so the cache never outgrows one copy of the workspace.
    const keep = new Set(shas);
    for (const sha of cache.keys()) if (!keep.has(sha)) cache.delete(sha);
    return cache;
  }

  /** Open issues as next.mjs lists them (every open issue; the label is a hint). */
  async issues() {
    if (this.noGh) return { items: [], error: 'skipped (--no-gh)' };
    try {
      const res = await this.api(`/repos/${this.config.owner}/${this.config.name}/issues?state=open&per_page=100`);
      const raw = await res.json();
      return {
        items: raw.filter((i) => !i.pull_request).map((i) => {
          const labels = (i.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name));
          return { source: 'issue', number: i.number, title: i.title, createdAt: i.created_at, url: i.html_url, labels, labelled: labels.includes('inbox') };
        }),
        error: null,
      };
    } catch (e) {
      return { items: [], error: `could not read GitHub Issues: ${e.message}` };
    }
  }

  async snapshot() {
    const [inputs, issues] = await Promise.all([this.fetchInputs(), this.issues()]);
    const dir = await mkdtemp(path.join(tmpdir(), 'orbex-mirror-'));
    try {
      for (const d of inputs.dirs) await mkdir(path.join(dir, d), { recursive: true });
      for (const [rel, text] of Object.entries(inputs.files)) {
        await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
        await writeFile(path.join(dir, rel), text);
      }
      const { next, index } = await buildSnapshotFromProducers({ root: dir, scripts: this.orbexScripts }, { noGh: true });
      // next.mjs ran offline: replace its "skipped" with the real issues, files first as it orders them.
      const files = next.inbox.filter((i) => i.source === 'file');
      next.inbox = [...files, ...issues.items];
      next.inboxError = issues.error;
      const { owner, name, prefix } = this.config;
      return {
        name: this.name,
        source: 'github',
        generatedAt: new Date().toISOString(),
        noGh: this.noGh,
        git: {
          sha: inputs.oid.slice(0, 7),
          dirty: false,
          githubBase: `https://github.com/${owner}/${name}/blob/${encodeURIComponent(inputs.branch)}/${prefix}`,
          upstream: inputs.branch,
          behind: null,
          ahead: null,
          error: null,
        },
        next,
        index,
      };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async readText(rel) {
    const branch = await this.resolveBranch();
    const p = `${this.config.prefix}${rel}`.split('/').map(encodeURIComponent).join('/');
    const res = await this.api(`/repos/${this.config.owner}/${this.config.name}/contents/${p}?ref=${encodeURIComponent(branch)}`, {
      headers: { accept: 'application/vnd.github.raw+json' },
    });
    return res.text();
  }

  async capture(entry, now = new Date()) {
    const branch = await this.resolveBranch();
    const content = captureContent(entry, now);
    const b64 = btoa(String.fromCharCode(...new TextEncoder().encode(content)));
    for (let attempt = 1; attempt <= 5; attempt++) {
      const name = captureFilename(entry.title, now, attempt);
      const p = `${this.config.prefix}inbox/${name}`.split('/').map(encodeURIComponent).join('/');
      try {
        const res = await this.api(`/repos/${this.config.owner}/${this.config.name}/contents/${p}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          // No `sha`: GitHub then refuses (422) rather than overwrite an existing file.
          body: JSON.stringify({ message: `inbox: ${entry.title}`, content: b64, branch }),
        });
        const out = await res.json();
        return { item: captureItem(name, entry, now), committed: true, commit: out.commit?.sha ?? null };
      } catch (e) {
        if (e.status === 422) continue;
        throw e;
      }
    }
    throw new Error('could not find a free filename in inbox/');
  }

  // ── Edit / discard (ORBI-92 addendum) ──────────────────────────────────────────────────────

  inboxContents(name) {
    if (!isInboxName(name)) throw new Error(`not an inbox file name: ${name}`);
    const p = `${this.config.prefix}inbox/${name}`.split('/').map(encodeURIComponent).join('/');
    return `/repos/${this.config.owner}/${this.config.name}/contents/${p}`;
  }

  /** GitHub's answer to a write based on a stale or missing file, as OUR 409/404. */
  static mapWriteError(e, name) {
    if (e.status === 409 || e.status === 422) return conflict(); // "sha does not match"
    if (e.status === 404) return gone(name);
    return e;
  }

  async readInbox(name) {
    const branch = await this.resolveBranch();
    let out;
    try {
      out = await (await this.api(`${this.inboxContents(name)}?ref=${encodeURIComponent(branch)}`)).json();
    } catch (e) {
      throw e.status === 404 ? gone(name) : e;
    }
    // `sha` is the blob sha — the same value LocalSource computes, so versions mean one thing.
    return { text: Buffer.from(out.content ?? '', 'base64').toString('utf8'), version: out.sha };
  }

  async editInbox({ name, version, title, body }) {
    const branch = await this.resolveBranch();
    const { text } = await this.readInbox(name);
    const next = editedContent(text, { title, body });
    try {
      const out = await (await this.api(this.inboxContents(name), {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        // The sha the EDITOR loaded, not the one just read: a change in between must be refused.
        body: JSON.stringify({ message: `inbox: edit ${title}`, content: Buffer.from(next, 'utf8').toString('base64'), sha: version, branch }),
      })).json();
      return { version: out.content?.sha ?? null, committed: true, commit: out.commit?.sha ?? null };
    } catch (e) {
      throw GitHubSource.mapWriteError(e, name);
    }
  }

  async discardInbox({ name, version }) {
    const branch = await this.resolveBranch();
    const { text } = await this.readInbox(name);
    const title = splitInbox(text).title || name;
    try {
      const out = await (await this.api(this.inboxContents(name), {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: `inbox: discard ${title}`, sha: version, branch }),
      })).json();
      return { committed: true, commit: out.commit?.sha ?? null };
    } catch (e) {
      throw GitHubSource.mapWriteError(e, name);
    }
  }
}
