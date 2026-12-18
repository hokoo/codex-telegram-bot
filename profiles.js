import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const bindingFile = join(homedir(), '.local/state/quota-balancing/binding.json');
const ancestor = (root, path) => path === root || (!relative(root, path).startsWith('..' + sep) &&
  relative(root, path) !== '..' && !isAbsolute(relative(root, path)));
const hash = email => createHash('sha256').update(email.trim().toLowerCase()).digest('hex');

export class ProfileRouter {
  constructor(config, {discover = async home => {
    const {stdout} = await exec('codex', ['app-server', 'daemon', 'version'],
      {env: {...process.env, CODEX_HOME: home}, timeout: 10000});
    return JSON.parse(stdout).socketPath;
  }, account} = {}) {
    this.config = config;
    const aliases = this.aliases();
    const homes = Object.values(config.profiles || {}).map(item => item.home).filter(Boolean);
    const sockets = Object.values(config.profiles || {}).map(item => item.socketPath).filter(Boolean);
    const roots = [...Object.keys(config.roots || {}), ...Object.values(config.profiles || {}).flatMap(item => item.roots || [])];
    const logins = Object.values(config.accounts || {}).map(item => item?.login);
    if (!aliases.length || !aliases.includes(config.default) || aliases.some(alias => !/^[a-z][a-z0-9_-]*$/i.test(alias)) ||
        [homes, sockets, roots, logins].some(values => new Set(values).size !== values.length) ||
        logins.some(login => !/^[a-f0-9]{64}$/.test(login)) ||
        Object.entries(config.profiles || {}).some(([, item]) => !item || item.home && !isAbsolute(item.home) ||
          item.socketPath && !isAbsolute(item.socketPath) || item.roots &&
          (!Array.isArray(item.roots) || item.roots.some(root => !isAbsolute(root)))) ||
        Object.entries(config.roots || {}).some(([root, alias]) => !isAbsolute(root) || !aliases.includes(alias)) ||
        Object.entries(config.accounts || {}).some(([alias, item]) => !aliases.includes(alias) ||
          !item || item.login && !/^[a-f0-9]{64}$/.test(item.login)) ||
        Object.entries(config.secondary || {}).some(([root, allowed]) => !isAbsolute(root) ||
          (Array.isArray(allowed) ? allowed : [allowed]).some(alias => !aliases.includes(alias))))
      throw new Error('Invalid Codex profile configuration');
    this.discover = discover;
    this.account = account;
    this.sockets = new Map();
    this.pendingSockets = new Map();
  }

  static async load(raw = process.env.TELEGRAM_CODEX_PROFILES, binding = bindingFile) {
    let config;
    if (raw) {
      try { config = JSON.parse(raw); }
      catch { throw new Error('Invalid Codex profile configuration'); }
    }
    else {
      try {
        let policy;
        try { policy = JSON.parse(await readFile(binding, 'utf8')).codex; }
        catch (err) { if (err.code === 'ENOENT') throw err; throw new Error('Invalid Codex profile binding'); }
        if (policy?.default && policy.roots && policy.accounts &&
            Object.values(policy.accounts).every(item => /^[a-f0-9]{64}$/.test(item?.login)) &&
            new Set(Object.values(policy.accounts).map(item => item.login)).size === Object.keys(policy.accounts).length) {
          config = {default: policy.default, roots: policy.roots, accounts: policy.accounts,
            secondary: policy.secondary};
        } else throw new Error('Invalid Codex profile binding');
      } catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
    config ||= {default: 'default', profiles: {default: {home: process.env.CODEX_HOME || join(homedir(), '.codex')}}};
    if (!config.default || !((config.profiles || config.accounts)?.[config.default]) ||
        (config.roots && (typeof config.roots !== 'object' || Array.isArray(config.roots))))
      throw new Error('Invalid Codex profile configuration');
    return new ProfileRouter(config);
  }

  profile(alias) {
    if (typeof alias !== 'string' || !/^[a-z][a-z0-9_-]*$/i.test(alias) || !this.aliases().includes(alias))
      throw new Error('Unknown Codex profile');
    return alias;
  }

  aliases() {
    return Object.keys(this.config.profiles || this.config.accounts || {[this.config.default || 'default']: {}});
  }

  home(alias) {
    this.profile(alias);
    return this.config.profiles?.[alias]?.home || join(homedir(), alias === this.config.default ? '.codex' : `.codex-${alias}`);
  }

  async fromHome(home) {
    const canonical = await realpath(home);
    const matches = await Promise.all(this.aliases().map(async alias =>
      (await realpath(this.home(alias)).catch(() => null)) === canonical ? alias : null));
    if (matches.filter(Boolean).length !== 1) throw new Error('CODEX_HOME has no unique configured profile');
    return matches.find(Boolean);
  }

  async forPath(path, secondaryAlias) {
    if (!isAbsolute(path)) throw new Error('Codex project path must be absolute');
    const canonical = await realpath(path);
    const roots = this.config.roots || Object.fromEntries(this.aliases().flatMap(alias =>
      (this.config.profiles?.[alias]?.roots || []).map(root => [root, alias])));
    const matches = (await Promise.all(Object.entries(roots).map(async ([root, alias]) => {
      try { return {root: await realpath(root), alias: this.profile(alias)}; }
      catch (err) { if (err.code === 'ENOENT') return null; throw err; }
    }))).filter(Boolean);
    if (new Set(matches.map(item => item.root)).size !== matches.length)
      throw new Error('Ambiguous Codex profile roots');
    const found = matches.filter(item => ancestor(item.root, canonical)).sort((a,b) => b.root.length - a.root.length);
    if (!found.length) {
      if (!secondaryAlias || secondaryAlias === this.config.default)
        return this.profile(this.config.default);
      if (!Object.keys(roots).length && !this.config.accounts)
        return this.profile(secondaryAlias || this.config.default);
      await this.checkSecondary(canonical, secondaryAlias);
      return secondaryAlias;
    }
    if (found[1]?.root.length === found[0].root.length && found[1].alias !== found[0].alias)
      throw new Error('Ambiguous Codex profile for project');
    const expected = found[0].alias;
    if (secondaryAlias && secondaryAlias !== expected) {
      await this.checkSecondary(canonical, secondaryAlias);
      return secondaryAlias;
    }
    return expected;
  }

  forCreationPath(path, source) {
    const policy = this.config.roots || this.config.accounts ||
      Object.values(this.config.profiles || {}).some(item => item.roots?.length);
    return this.forPath(path, policy ? undefined : source);
  }

  async checkSecondary(canonical, alias) {
    let gitRoot = canonical;
    try { gitRoot = (await exec('git', ['-C', canonical, 'rev-parse', '--show-toplevel'], {timeout: 10000})).stdout.trim(); }
    catch { /* An exact non-Git project can still have an explicit exception. */ }
    const secondary = this.config.secondary?.[await realpath(gitRoot)];
    if (secondary !== alias && !(Array.isArray(secondary) && secondary.includes(alias)))
      throw new Error('Codex profile does not own this project');
  }

  async socket(alias) {
    this.profile(alias);
    const home = await realpath(this.home(alias)).catch(() => null);
    if (home) for (const other of this.aliases()) if (other !== alias &&
        await realpath(this.home(other)).catch(() => null) === home)
      throw new Error('Ambiguous Codex profile homes');
    const configured = this.config.profiles?.[alias]?.socketPath;
    if (configured) {
      if (this.aliases().some(other => other !== alias && this.sockets.get(other) === configured))
        throw new Error('Ambiguous Codex profile sockets');
      return configured;
    }
    // A stopped daemon must not prevent other profiles from routing.
    if (!this.pendingSockets.has(alias)) this.pendingSockets.set(alias, Promise.resolve()
      .then(() => this.discover(this.home(alias)))
      .finally(() => this.pendingSockets.delete(alias)));
    try {
      const path = await this.pendingSockets.get(alias);
      if (!path) throw new Error('Codex daemon unavailable');
      if (this.aliases().some(other => other !== alias &&
          (this.sockets.get(other) || this.config.profiles?.[other]?.socketPath) === path))
        throw new Error('Ambiguous Codex profile sockets');
      this.sockets.set(alias, path);
      return path;
    } catch {
      this.sockets.delete(alias);
      throw new Error(`Codex profile ${alias} unavailable`);
    }
  }

  async verify(alias, cwd, account) {
    this.profile(alias);
    if (await this.forPath(cwd, alias) !== alias) throw new Error('Codex session belongs to another profile');
    await this.verifyAccount(alias, account);
  }

  async verifyAccount(alias, account) {
    this.profile(alias);
    const expected = this.config.accounts?.[alias]?.login;
    if (expected) {
      let info;
      try { info = await account(); }
      catch { throw new Error('Codex profile identity unavailable'); }
      const email = info?.account?.email || info?.email;
      const plan = info?.account?.planType || info?.account?.plan || info?.planType;
      const type = info?.account?.type || info?.type;
      if (type !== 'chatgpt' || !email || hash(email) !== expected ||
          !['plus', 'pro', 'prolite'].includes(String(plan).toLowerCase()))
        throw new Error('Codex paid account does not match configured profile');
    }
  }
}
