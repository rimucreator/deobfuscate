'use strict';

const parser = require('@babel/parser');
const traverse = require('@babel/traverse').default;
const generate = require('@babel/generator').default;
const t = require('@babel/types');
const vm = require('vm');

const MAX_PASSES = 8;
const MAX_EVAL_UNWRAPS = 100;
const VM_TIMEOUT_MS = 1000;

const PARSE_OPTS = {
  sourceType: 'unambiguous',
  allowReturnOutsideFunction: true,
  allowAwaitOutsideFunction: true,
  allowSuperOutsideMethod: true,
  errorRecovery: false,
};

const GEN_OPTS = { jsescOption: { minimal: true } };

// ---------- helpers ----------

function collectIdentifiers(node, out = new Set()) {
  if (!node || typeof node.type !== 'string') return out;
  if (t.isIdentifier(node)) out.add(node.name);
  for (const key of t.VISITOR_KEYS[node.type] || []) {
    const child = node[key];
    if (Array.isArray(child)) child.forEach((c) => collectIdentifiers(c, out));
    else collectIdentifiers(child, out);
  }
  return out;
}

function declaredNames(stmt) {
  if (t.isFunctionDeclaration(stmt) && stmt.id) return [stmt.id.name];
  if (t.isVariableDeclaration(stmt)) {
    return stmt.declarations.filter((d) => t.isIdentifier(d.id)).map((d) => d.id.name);
  }
  return [];
}

const isSimpleLiteral = (n) =>
  t.isStringLiteral(n) || t.isNumericLiteral(n) || t.isBooleanLiteral(n) || t.isNullLiteral(n);

function isPureInit(init) {
  if (init == null) return true;
  if (isSimpleLiteral(init)) return true;
  if (t.isFunctionExpression(init) || t.isArrowFunctionExpression(init)) return true;
  return t.isArrayExpression(init) && init.elements.every((e) => e && isSimpleLiteral(e));
}

// ---------- pass: normalisasi ----------

function normalizeLiterals(ast) {
  traverse(ast, {
    'NumericLiteral|StringLiteral'(path) {
      if (path.node.extra) path.node.extra = undefined;
    },
  });
}

function simplifyArrayTricks(ast) {
  let n = 0;
  traverse(ast, {
    UnaryExpression: {
      exit(path) {
        const { operator, argument } = path.node;
        if (!t.isArrayExpression(argument) || argument.elements.length) return;
        if (operator === '!') {
          path.replaceWith(t.booleanLiteral(false));
          n++;
        } else if (operator === '+') {
          path.replaceWith(t.numericLiteral(0));
          n++;
        }
      },
    },
  });
  return n;
}

function foldConstants(ast) {
  let n = 0;
  traverse(ast, {
    'UnaryExpression|BinaryExpression'(path) {
      const node = path.node;
      if (t.isUnaryExpression(node, { operator: '-' }) && t.isNumericLiteral(node.argument)) return;

      const { confident, value } = path.evaluate();
      if (!confident) return;

      const ok =
        typeof value === 'string' ||
        typeof value === 'boolean' ||
        (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0));
      if (!ok) return;

      path.replaceWith(t.valueToNode(value));
      n++;
    },
  });
  return n;
}

function simplifyMembers(ast) {
  let n = 0;
  traverse(ast, {
    MemberExpression(path) {
      const { computed, property } = path.node;
      if (!computed || !t.isStringLiteral(property)) return;
      if (!t.isValidIdentifier(property.value, false)) return;
      path.node.computed = false;
      path.node.property = t.identifier(property.value);
      n++;
    },
  });
  return n;
}

function pruneBranches(ast) {
  let n = 0;
  traverse(ast, {
    IfStatement: {
      exit(path) {
        const r = path.get('test').evaluate();
        if (!r.confident) return;
        n++;
        if (r.value) path.replaceWith(path.node.consequent);
        else if (path.node.alternate) path.replaceWith(path.node.alternate);
        else path.remove();
      },
    },
    ConditionalExpression: {
      exit(path) {
        const r = path.get('test').evaluate();
        if (!r.confident) return;
        n++;
        path.replaceWith(r.value ? path.node.consequent : path.node.alternate);
      },
    },
  });
  return n;
}

function unwrapEval(ast) {
  let n = 0;
  traverse(ast, {
    CallExpression: {
      exit(path) {
        if (n >= MAX_EVAL_UNWRAPS) return;
        const { callee, arguments: args } = path.node;
        if (!t.isIdentifier(callee, { name: 'eval' })) return;
        if (args.length !== 1 || !t.isStringLiteral(args[0])) return;

        let inner;
        try {
          inner = parser.parse(args[0].value, PARSE_OPTS).program.body;
        } catch (_) {
          return;
        }

        if (path.parentPath.isExpressionStatement()) {
          path.parentPath.replaceWithMultiple(inner);
        } else if (inner.length === 1 && t.isExpressionStatement(inner[0])) {
          path.replaceWith(inner[0].expression);
        } else {
          return;
        }
        n++;
      },
    },
  });
  return n;
}

function removeUnusedDecls(ast) {
  let n = 0;
  traverse(ast, {
    Program(programPath) {
      programPath.scope.crawl();
      for (const binding of Object.values(programPath.scope.bindings)) {
        if (binding.referenced || binding.constantViolations.length) continue;
        const bp = binding.path;
        const pure =
          bp.isFunctionDeclaration() ||
          (bp.isVariableDeclarator() && isPureInit(bp.node.init));
        if (pure) {
          bp.remove();
          n++;
        }
      }
    },
  });
  return n;
}

// ---------- pass: string array ----------

function findDecoders(body, arrName) {
  const names = [];
  for (const stmt of body) {
    const isFn =
      t.isFunctionDeclaration(stmt) ||
      (t.isVariableDeclaration(stmt) &&
        stmt.declarations.some(
          (d) => t.isFunctionExpression(d.init) || t.isArrowFunctionExpression(d.init)
        ));
    if (!isFn || !collectIdentifiers(stmt).has(arrName)) continue;
    names.push(...declaredNames(stmt));
  }
  return names;
}

function collectSetup(body, arrName, decName) {
  const wanted = new Set([arrName, decName]);
  const picked = new Set();
  let changed = true;

  while (changed) {
    changed = false;
    for (const stmt of body) {
      if (picked.has(stmt)) continue;

      const isRotator =
        t.isExpressionStatement(stmt) &&
        t.isCallExpression(stmt.expression) &&
        (t.isFunctionExpression(stmt.expression.callee) ||
          t.isArrowFunctionExpression(stmt.expression.callee)) &&
        collectIdentifiers(stmt).has(arrName);

      const needed = isRotator || declaredNames(stmt).some((n) => wanted.has(n));
      if (!needed) continue;

      picked.add(stmt);
      changed = true;
      for (const id of collectIdentifiers(stmt)) wanted.add(id);
    }
  }
  return body.filter((s) => picked.has(s));
}

function replaceDecoderCalls(ast, decName, decode) {
  let n = 0;
  traverse(ast, {
    CallExpression(path) {
      const { callee, arguments: args } = path.node;
      if (!t.isIdentifier(callee, { name: decName })) return;
      if (!args.every((a) => t.isNumericLiteral(a) || t.isStringLiteral(a))) return;

      try {
        const value = decode(...args.map((a) => a.value));
        if (typeof value === 'string') {
          path.replaceWith(t.stringLiteral(value));
          n++;
        }
      } catch (_) {
        // Biarkan pemanggilan asli jika decoder gagal di sini.
      }
    },
  });
  return n;
}

function decodeStringArrays(ast) {
  const body = ast.program.body;

  const arrayNames = [];
  for (const stmt of body) {
    if (!t.isVariableDeclaration(stmt)) continue;
    for (const d of stmt.declarations) {
      if (
        t.isIdentifier(d.id) &&
        t.isArrayExpression(d.init) &&
        d.init.elements.length >= 4 &&
        d.init.elements.every((e) => t.isStringLiteral(e))
      ) {
        arrayNames.push(d.id.name);
      }
    }
  }

  let total = 0;
  for (const arrName of arrayNames) {
    for (const decName of findDecoders(body, arrName)) {
      const setup = collectSetup(body, arrName, decName);
      let decode;
      try {
        const ctx = vm.createContext({});
        const src = setup.map((s) => generate(s).code).join('\n');
        vm.runInContext(src, ctx, { timeout: VM_TIMEOUT_MS });
        decode = ctx[decName];
      } catch (_) {
        continue;
      }
      if (typeof decode !== 'function') continue;
      total += replaceDecoderCalls(ast, decName, decode);
    }
  }
  return total;
}

// ---------- orkestrator ----------

function deobfuscate(code) {
  const stats = new Map();
  const bump = (label, n) => {
    if (n > 0) stats.set(label, (stats.get(label) || 0) + n);
  };

  let current = code;

  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const ast = parser.parse(current, PARSE_OPTS);
    traverse.cache.clear();

    normalizeLiterals(ast);
    bump('Penyederhanaan array kosong', simplifyArrayTricks(ast));
    bump('String array decoding', decodeStringArrays(ast));
    bump('Constant folding', foldConstants(ast));
    bump('Akses properti disederhanakan', simplifyMembers(ast));
    bump('Cabang kode mati dihapus', pruneBranches(ast));
    bump('eval() dibuka', unwrapEval(ast));
    bump('Deklarasi tak terpakai dihapus', removeUnusedDecls(ast));

    const next = generate(ast, GEN_OPTS).code;
    if (next === current) break;
    current = next;
  }

  return {
    output: current,
    transformations: [...stats].map(([type, count]) => ({ type, count })),
  };
}

module.exports = { deobfuscate };