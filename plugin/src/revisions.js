'use strict';
// .lantern/revisions/: a hidden git repo holding every published version of
// every artifact, so history and diffs work even when the project has no git.
// One file per artifact, one commit per version; `revision_ref` is the commit.
// If git is not installed, versions are kept as plain files instead.

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'Lantern',
  GIT_AUTHOR_EMAIL: 'lantern@localhost',
  GIT_COMMITTER_NAME: 'Lantern',
  GIT_COMMITTER_EMAIL: 'lantern@localhost',
};

class Revisions {
  constructor(dir) {
    this.dir = dir;
    this.git = null; // decided on first use
  }

  run(args, input) {
    const r = spawnSync('git', args, {
      cwd: this.dir,
      env: { ...process.env, ...GIT_ENV },
      input,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (r.error) {
      if (r.error.code === 'ENOENT') return null;
      throw r.error;
    }
    if (r.status !== 0) throw new Error(`git ${args[0]} failed: ${(r.stderr || '').trim()}`);
    return r.stdout;
  }

  init() {
    if (this.git !== null) return this.git;
    fs.mkdirSync(this.dir, { recursive: true });
    if (fs.existsSync(path.join(this.dir, '.git'))) { this.git = true; return true; }
    const out = this.run(['init', '--quiet', '--initial-branch=main']);
    this.git = out !== null;
    return this.git;
  }

  fileFor(artifactId, ext) {
    return `${artifactId}${ext}`;
  }

  // Stores one version and returns its ref.
  save(artifactId, version, ext, content) {
    const file = this.fileFor(artifactId, ext);
    if (this.init()) {
      fs.writeFileSync(path.join(this.dir, file), content);
      this.run(['add', '--', file]);
      // --allow-empty: restoring identical content is still a new version.
      this.run(['commit', '--quiet', '--allow-empty', '--no-verify', '-m', `${artifactId} v${version}`]);
      return this.run(['rev-parse', 'HEAD']).trim();
    }
    const rel = path.join(artifactId, `v${version}${ext}`);
    fs.mkdirSync(path.join(this.dir, artifactId), { recursive: true });
    fs.writeFileSync(path.join(this.dir, rel), content);
    return `file:${rel}`;
  }

  read(ref, artifactId, ext) {
    if (!ref) return null;
    if (ref.startsWith('file:')) {
      try { return fs.readFileSync(path.join(this.dir, ref.slice(5)), 'utf8'); } catch { return null; }
    }
    try {
      return this.run(['show', `${ref}:${this.fileFor(artifactId, ext)}`]);
    } catch {
      return null;
    }
  }
}

module.exports = { Revisions };
