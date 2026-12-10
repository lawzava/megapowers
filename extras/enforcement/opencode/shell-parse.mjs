/**
 * Shell parsing helpers shared by the external-effect check, the session
 * guards, and the verification receipt. Mirrors
 * extras/enforcement/cmd/megapowers-enforce/shell_parse.go.
 */

export function stripGroupDelimiters(tokens) {
  let out = [...tokens];
  while (out.length > 0) {
    const t = out[0];
    if (t === '{' || t === '!') {
      out = out.slice(1);
      continue;
    }
    const trimmed = t.replace(/^\(+/, '');
    if (trimmed !== t) {
      out = trimmed === '' ? out.slice(1) : [trimmed, ...out.slice(1)];
      continue;
    }
    break;
  }
  while (out.length > 0) {
    const last = out[out.length - 1];
    if (last === '}') {
      out = out.slice(0, -1);
      continue;
    }
    const trimmed = last.replace(/\)+$/, '');
    if (trimmed !== last) {
      out = trimmed === '' ? out.slice(0, -1) : [...out.slice(0, -1), trimmed];
      continue;
    }
    break;
  }
  return out;
}

export function stripHeredocBodies(command) {
  if (!command.includes('<<')) return command;
  const lines = command.split('\n');
  const out = [];
  const pending = [];
  for (const line of lines) {
    if (pending.length > 0) {
      const top = pending[0];
      const candidate = top.stripTabs ? line.replace(/^\t+/, '') : line;
      if (candidate === top.delimiter) {
        pending.shift();
      }
      continue;
    }
    out.push(line);
    let quote = '';
    let escaped = false;
    for (let i = 0; i < line.length; i += 1) {
      const c = line[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (!quote && c === '\\') {
        escaped = true;
        continue;
      }
      if (quote) {
        if (c === quote) quote = '';
        continue;
      }
      if (c === "'" || c === '"') {
        quote = c;
        continue;
      }
      if (c === '<' && line[i + 1] === '<') {
        if (line[i + 2] === '<') {
          i += 2;
          continue;
        }
        let j = i + 2;
        let stripTabs = false;
        if (line[j] === '-') {
          stripTabs = true;
          j += 1;
        }
        while (j < line.length && (line[j] === ' ' || line[j] === '\t')) j += 1;
        let delim = '';
        let dq = '';
        while (j < line.length) {
          const ch = line[j];
          if (dq) {
            if (ch === dq) {
              dq = '';
              j += 1;
              continue;
            }
            delim += ch;
            j += 1;
            continue;
          }
          if (ch === "'" || ch === '"') {
            dq = ch;
            j += 1;
            continue;
          }
          if (ch === '\\' && j + 1 < line.length) {
            delim += line[j + 1];
            j += 2;
            continue;
          }
          if (/[\s;&|<>()]/.test(ch)) break;
          delim += ch;
          j += 1;
        }
        if (delim) pending.push({ delimiter: delim, stripTabs });
        i = j - 1;
      }
    }
  }
  return out.join('\n');
}

export function splitShellSegments(command) {
  command = stripHeredocBodies(command);
  const segments = [];
  let cur = '';
  let quote = '';
  let escaped = false;
  for (let i = 0; i < command.length; i += 1) {
    const c = command[i];
    if (escaped) {
      cur += c;
      escaped = false;
      continue;
    }
    if (!quote && c === '\\') {
      escaped = true;
      cur += c;
      continue;
    }
    if (quote) {
      if (c === quote) quote = '';
      cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
      continue;
    }
    if (c === ';' || c === '\n' || c === '|' || c === '&') {
      if (cur.trim()) segments.push(cur);
      cur = '';
      if ((c === '|' || c === '&') && command[i + 1] === c) i += 1;
      continue;
    }
    cur += c;
  }
  if (cur.trim()) segments.push(cur);
  return segments;
}

export function tokenizeShell(segment) {
  const tokens = [];
  let cur = '';
  let quote = '';
  let escaped = false;
  let inToken = false;
  for (let i = 0; i < segment.length; i += 1) {
    const c = segment[i];
    if (escaped) {
      cur += c;
      escaped = false;
      inToken = true;
      continue;
    }
    if (!quote && c === '\\') {
      escaped = true;
      inToken = true;
      continue;
    }
    if (quote) {
      if (c === quote) quote = '';
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      inToken = true;
      continue;
    }
    if (/\s/.test(c)) {
      if (inToken) {
        tokens.push(cur);
        cur = '';
        inToken = false;
      }
      continue;
    }
    cur += c;
    inToken = true;
  }
  if (inToken) tokens.push(cur);
  return tokens;
}

export function baseName(token) {
  const idx = token.lastIndexOf('/');
  return idx >= 0 ? token.slice(idx + 1) : token;
}

export function stripLeadingEnvAndWrappers(tokens) {
  return stripLeadingEnvAndWrappersCollect(tokens).tokens;
}

/** Also returns the NAME=value assignments removed, including those passed through `env`. */
export function stripLeadingEnvAndWrappersCollect(tokens) {
  const assigns = [];
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t.includes('=') && !t.startsWith('-') && !t.startsWith('=')) {
      assigns.push(t);
      i += 1;
      continue;
    }
    const base = baseName(t);
    if (base === 'env') {
      i += 1;
      while (i < tokens.length) {
        const arg = tokens[i];
        if (arg === '--') {
          i += 1;
          break;
        }
        if (arg === '-S' || arg === '--split-string') {
          if (i + 1 < tokens.length) {
            const expanded = tokenizeShell(tokens[i + 1]);
            tokens = [...tokens.slice(0, i), ...expanded, ...tokens.slice(i + 2)];
            continue;
          }
          i += 1;
          continue;
        }
        if (arg.startsWith('-S') && arg.length > 2) {
          const expanded = tokenizeShell(arg.slice(2));
          tokens = [...tokens.slice(0, i), ...expanded, ...tokens.slice(i + 1)];
          continue;
        }
        if (arg.startsWith('--split-string=')) {
          const expanded = tokenizeShell(arg.slice('--split-string='.length));
          tokens = [...tokens.slice(0, i), ...expanded, ...tokens.slice(i + 1)];
          continue;
        }
        if (['-u', '--unset', '-C', '--chdir'].includes(arg)) {
          i += i + 1 < tokens.length ? 2 : 1;
          continue;
        }
        if (arg.startsWith('-')) {
          i += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === 'sudo') {
      i += 1;
      while (i < tokens.length) {
        const arg = tokens[i];
        if (arg === '--') {
          i += 1;
          break;
        }
        if (['-u', '-g', '-C', '-h', '-p', '-r', '-t', '-U'].includes(arg)) {
          i += i + 1 < tokens.length ? 2 : 1;
          continue;
        }
        if (arg.startsWith('-')) {
          i += 1;
          continue;
        }
        break;
      }
      continue;
    }
    if (['command', 'nohup', 'exec'].includes(base)) {
      i += 1;
      while (i < tokens.length && tokens[i].startsWith('-')) {
        const arg = tokens[i];
        i += 1;
        if (arg === '--') break;
      }
      continue;
    }
    if (base === 'timeout') {
      i += 1;
      while (i < tokens.length) {
        const arg = tokens[i];
        if (arg === '--') {
          i += 1;
          break;
        }
        if (['-k', '--kill-after', '-s', '--signal'].includes(arg)) {
          i += i + 1 < tokens.length ? 2 : 1;
          continue;
        }
        if (arg.startsWith('-')) {
          i += 1;
          continue;
        }
        break;
      }
      if (i < tokens.length) i += 1; // duration argument
      continue;
    }
    if (base === 'nice') {
      i += 1;
      if (i + 1 < tokens.length && (tokens[i] === '-n' || tokens[i] === '--adjustment')) i += 2;
      else if (i < tokens.length && tokens[i].startsWith('-')) i += 1;
      continue;
    }
    break;
  }
  return { tokens: tokens.slice(i), assigns };
}

export function nestedShellScript(tokens) {
  if (tokens.length < 3) return null;
  const base = baseName(tokens[0]);
  if (['sh', 'bash', 'zsh', 'dash', 'ksh'].includes(base)) {
    for (let i = 1; i < tokens.length - 1; i += 1) {
      if (['-c', '-lc', '-ec'].includes(tokens[i])) return tokens[i + 1];
    }
  }
  if (base === 'eval') {
    return tokens.slice(1).join(' ');
  }
  return null;
}

export function gitSubcommand(args) {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '-C' || a === '-c' || a === '--git-dir' || a === '--work-tree') {
      i += 1;
      continue;
    }
    if (a.startsWith('-')) continue;
    return [a, args.slice(i + 1)];
  }
  return ['', []];
}
