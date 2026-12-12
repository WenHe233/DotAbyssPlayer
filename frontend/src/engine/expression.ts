export type ScriptVarValue = number | string | boolean;

/**
 * CSP-safe expression evaluator and `NovelModelVal` variable store for ADV scripts.
 * Supports `$var` / `{var}` interpolation, arithmetic (`+ - * / %`), comparisons (`== != < <= > >=`),
 * boolean operators (`&& || !`), and variable mutation operations (`set`, `add`, `sub`, `mul`, `div`, `mod`, `rand`).
 */
export class NovelVariableStore {
  private vars = new Map<string, ScriptVarValue>();

  constructor(initial?: Record<string, ScriptVarValue>) {
    if (initial) {
      for (const [k, v] of Object.entries(initial)) {
        this.vars.set(this.normKey(k), v);
      }
    }
  }

  private normKey(name: string): string {
    return name.trim().replace(/^[$@]/, '');
  }

  public get(name: string, fallback: ScriptVarValue = 0): ScriptVarValue {
    const k = this.normKey(name);
    return this.vars.has(k) ? this.vars.get(k)! : fallback;
  }

  public getNumber(name: string, fallback = 0): number {
    const v = this.get(name, fallback);
    if (typeof v === 'number') return v;
    if (typeof v === 'boolean') return v ? 1 : 0;
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }

  public set(name: string, value: ScriptVarValue): void {
    this.vars.set(this.normKey(name), value);
  }

  public has(name: string): boolean {
    return this.vars.has(this.normKey(name));
  }

  public clear(): void {
    this.vars.clear();
  }

  public snapshot(): Record<string, ScriptVarValue> {
    const out: Record<string, ScriptVarValue> = {};
    for (const [k, v] of this.vars.entries()) {
      out[k] = v;
    }
    return out;
  }

  public restore(snap: Record<string, ScriptVarValue>): void {
    this.vars.clear();
    for (const [k, v] of Object.entries(snap)) {
      this.vars.set(this.normKey(k), v);
    }
  }

  /** Interpolates `$var` and `{var}` tokens inside command string arguments */
  public interpolateString(raw: string): string {
    if (!raw || (!raw.includes('$') && !raw.includes('{'))) return raw;
    return raw
      .replace(/\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => String(this.get(name, '')))
      .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (_m, name: string) => String(this.get(name, 0)));
  }

  /** Applies `val` / `calc` mutation commands */
  public applyMutation(name: string, op: string, rhsRaw: string): ScriptVarValue {
    const key = this.normKey(name);
    const opNorm = op.trim().toUpperCase();
    const rhsVal = evaluateExpression(rhsRaw, this);

    if (opNorm === '=' || opNorm === 'SET') {
      this.vars.set(key, rhsVal);
      return rhsVal;
    }

    const curNum = this.getNumber(key, 0);
    const rhsNum = toNumber(rhsVal);
    let next: number;
    switch (opNorm) {
      case '+':
      case '+=':
      case 'ADD':
        next = curNum + rhsNum;
        break;
      case '-':
      case '-=':
      case 'SUB':
        next = curNum - rhsNum;
        break;
      case '*':
      case '*=':
      case 'MUL':
        next = curNum * rhsNum;
        break;
      case '/':
      case '/=':
      case 'DIV':
        next = rhsNum !== 0 ? curNum / rhsNum : 0;
        break;
      case '%':
      case '%=':
      case 'MOD':
        next = rhsNum !== 0 ? curNum % rhsNum : 0;
        break;
      case 'RAND':
      case 'RANDOM':
        next = Math.floor(Math.random() * Math.max(1, Math.floor(rhsNum)));
        break;
      default:
        this.vars.set(key, rhsVal);
        return rhsVal;
    }
    this.vars.set(key, next);
    return next;
  }
}

type Token =
  | { type: 'num'; value: number }
  | { type: 'str'; value: string }
  | { type: 'bool'; value: boolean }
  | { type: 'ident'; value: string }
  | { type: 'op'; value: string }
  | { type: 'lparen' }
  | { type: 'rparen' };

function toNumber(v: ScriptVarValue): number {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function toBoolean(v: ScriptVarValue): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  const s = v.trim().toUpperCase();
  if (!s || s === '0' || s === 'FALSE' || s === 'OFF' || s === 'NONE') return false;
  return true;
}

function tokenize(expr: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ type: 'lparen' });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen' });
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      let buf = '';
      while (j < expr.length && expr[j] !== quote) {
        if (expr[j] === '\\' && j + 1 < expr.length) {
          buf += expr[j + 1];
          j += 2;
        } else {
          buf += expr[j];
          j++;
        }
      }
      tokens.push({ type: 'str', value: buf });
      i = j + 1;
      continue;
    }
    const two = expr.slice(i, i + 2);
    if (['==', '!=', '<=', '>=', '&&', '||', '<>'].includes(two)) {
      tokens.push({ type: 'op', value: two === '<>' ? '!=' : two });
      i += 2;
      continue;
    }
    if (['+', '-', '*', '/', '%', '<', '>', '!', '='].includes(ch)) {
      tokens.push({ type: 'op', value: ch === '=' ? '==' : ch });
      i++;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(expr[i + 1] || ''))) {
      let j = i;
      while (j < expr.length && /[0-9.]/.test(expr[j])) j++;
      tokens.push({ type: 'num', value: parseFloat(expr.slice(i, j)) });
      i = j;
      continue;
    }
    if (/[$@A-Za-z_\u0080-\uFFFF]/.test(ch)) {
      let j = i + 1;
      while (j < expr.length && /[A-Za-z0-9_.\u0080-\uFFFF]/.test(expr[j])) j++;
      const word = expr.slice(i, j);
      const upper = word.toUpperCase();
      if (upper === 'TRUE' || upper === 'ON') {
        tokens.push({ type: 'bool', value: true });
      } else if (upper === 'FALSE' || upper === 'OFF') {
        tokens.push({ type: 'bool', value: false });
      } else if (upper === 'AND') {
        tokens.push({ type: 'op', value: '&&' });
      } else if (upper === 'OR') {
        tokens.push({ type: 'op', value: '||' });
      } else {
        tokens.push({ type: 'ident', value: word });
      }
      i = j;
      continue;
    }
    i++;
  }
  return tokens;
}

export function evaluateExpression(expr: string, store: NovelVariableStore): ScriptVarValue {
  const trimmed = (expr ?? '').trim();
  if (!trimmed) return false;
  const tokens = tokenize(trimmed);
  if (tokens.length === 0) return false;

  let pos = 0;
  const peek = (): Token | undefined => tokens[pos];
  const consume = (): Token => tokens[pos++];

  function parseOr(): ScriptVarValue {
    let left = parseAnd();
    while (peek()?.type === 'op' && (peek() as { type: 'op'; value: string }).value === '||') {
      consume();
      const right = parseAnd();
      left = toBoolean(left) || toBoolean(right);
    }
    return left;
  }

  function parseAnd(): ScriptVarValue {
    let left = parseEquality();
    while (peek()?.type === 'op' && (peek() as { type: 'op'; value: string }).value === '&&') {
      consume();
      const right = parseEquality();
      left = toBoolean(left) && toBoolean(right);
    }
    return left;
  }

  function parseEquality(): ScriptVarValue {
    let left = parseRelational();
    while (peek()?.type === 'op') {
      const op = (peek() as { type: 'op'; value: string }).value;
      if (op !== '==' && op !== '!=') break;
      consume();
      const right = parseRelational();
      const eq =
        typeof left === 'string' && typeof right === 'string'
          ? left === right
          : Number.isFinite(Number(left)) && Number.isFinite(Number(right)) && left !== '' && right !== ''
            ? toNumber(left) === toNumber(right)
            : String(left) === String(right);
      left = op === '==' ? eq : !eq;
    }
    return left;
  }

  function parseRelational(): ScriptVarValue {
    let left = parseAdditive();
    while (peek()?.type === 'op') {
      const op = (peek() as { type: 'op'; value: string }).value;
      if (op !== '<' && op !== '<=' && op !== '>' && op !== '>=') break;
      consume();
      const right = parseAdditive();
      const ln = toNumber(left);
      const rn = toNumber(right);
      if (op === '<') left = ln < rn;
      else if (op === '<=') left = ln <= rn;
      else if (op === '>') left = ln > rn;
      else left = ln >= rn;
    }
    return left;
  }

  function parseAdditive(): ScriptVarValue {
    let left = parseMultiplicative();
    while (peek()?.type === 'op') {
      const op = (peek() as { type: 'op'; value: string }).value;
      if (op !== '+' && op !== '-') break;
      consume();
      const right = parseMultiplicative();
      if (op === '+' && (typeof left === 'string' || typeof right === 'string')) {
        const lNum = Number(left);
        const rNum = Number(right);
        if (Number.isFinite(lNum) && Number.isFinite(rNum) && left !== '' && right !== '') {
          left = lNum + rNum;
        } else {
          left = String(left) + String(right);
        }
      } else {
        left = op === '+' ? toNumber(left) + toNumber(right) : toNumber(left) - toNumber(right);
      }
    }
    return left;
  }

  function parseMultiplicative(): ScriptVarValue {
    let left = parseUnary();
    while (peek()?.type === 'op') {
      const op = (peek() as { type: 'op'; value: string }).value;
      if (op !== '*' && op !== '/' && op !== '%') break;
      consume();
      const right = parseUnary();
      const ln = toNumber(left);
      const rn = toNumber(right);
      if (op === '*') left = ln * rn;
      else if (op === '/') left = rn !== 0 ? ln / rn : 0;
      else left = rn !== 0 ? ln % rn : 0;
    }
    return left;
  }

  function parseUnary(): ScriptVarValue {
    const t = peek();
    if (t?.type === 'op') {
      if (t.value === '!') {
        consume();
        return !toBoolean(parseUnary());
      }
      if (t.value === '-') {
        consume();
        return -toNumber(parseUnary());
      }
      if (t.value === '+') {
        consume();
        return +toNumber(parseUnary());
      }
    }
    return parsePrimary();
  }

  function parsePrimary(): ScriptVarValue {
    const t = peek();
    if (!t) return 0;
    if (t.type === 'lparen') {
      consume();
      const inner = parseOr();
      if (peek()?.type === 'rparen') consume();
      return inner;
    }
    if (t.type === 'num' || t.type === 'str' || t.type === 'bool') {
      consume();
      return t.value;
    }
    if (t.type === 'ident') {
      consume();
      if (t.value.startsWith('$') || t.value.startsWith('@') || store.has(t.value)) {
        return store.get(t.value, 0);
      }
      // Bare identifier compared against string literal or unknown zero-initialized variable
      return store.has(t.value) ? store.get(t.value, 0) : t.value;
    }
    consume();
    return 0;
  }

  return parseOr();
}

export function evaluateCondition(expr: string, store: NovelVariableStore): boolean {
  return toBoolean(evaluateExpression(expr, store));
}

/** Parses NovelArguments helper conventions (`GetOn`, `GetFloat`, `GetInt`, `GetByte`, `GetString`) */
export class NovelArgsReader {
  constructor(
    private readonly rawArgs: string[],
    private readonly store?: NovelVariableStore
  ) {}

  public count(): number {
    return Math.max(0, this.rawArgs.length - 1);
  }

  public getCommand(): string {
    return (this.rawArgs[0] ?? '').trim().toLowerCase();
  }

  public getString(index1Based: number, defaultValue = ''): string {
    const raw = this.rawArgs[index1Based];
    if (raw === undefined || raw === '') return defaultValue;
    const trimmed = raw.trim();
    if (trimmed === '') return defaultValue;
    return this.store ? this.store.interpolateString(trimmed) : trimmed;
  }

  public getFloat(index1Based: number, defaultValue = 0): number {
    const s = this.getString(index1Based, '');
    if (s === '') return defaultValue;
    const n = Number(s);
    if (Number.isFinite(n)) return n;
    if (this.store) {
      const ev = evaluateExpression(s, this.store);
      if (typeof ev === 'number' && Number.isFinite(ev)) return ev;
    }
    return defaultValue;
  }

  public getInt(index1Based: number, defaultValue = 0): number {
    return Math.trunc(this.getFloat(index1Based, defaultValue));
  }

  public getByte(index1Based: number, defaultValue = 0): number {
    const v = Math.round(this.getFloat(index1Based, defaultValue));
    return Math.max(0, Math.min(255, v));
  }

  public getOn(index1Based: number, defaultValue = false): boolean {
    const s = this.getString(index1Based, '').toUpperCase();
    if (!s) return defaultValue;
    if (s === 'ON' || s === 'TRUE' || s === '1' || s === 'YES') return true;
    if (s === 'OFF' || s === 'FALSE' || s === '0' || s === 'NO') return false;
    return defaultValue;
  }
}
