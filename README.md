this a demo deobfuscate script, its open source, u can keep this for free and u can develop this script

code every file

api/deobfuscate.js:
'use strict';

const { deobfuscate } = require('../lib/deobfuscate');
const { analyze } = require('../lib/analyzer');

const MAX_CODE_CHARS = 500_000;

module.exports = (req, res) => {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const code = req.body?.code;
  if (typeof code !== 'string' || !code.trim()) {
    return res.status(400).json({ error: 'Invalid code' });
  }
  if (code.length > MAX_CODE_CHARS) {
    return res.status(413).json({ error: 'Code too large' });
  }

  try {
    const findings = analyze(code);
    const result = deobfuscate(code);

    return res.status(200).json({
      success: true,
      output: result.output,
      findings,
      transformations: result.transformations,
      stats: {
        input_length: code.length,
        output_length: result.output.length,
        detections: findings.length,
        transformations: result.transformations.reduce((sum, t) => sum + t.count, 0),
      },
    });
  } catch (err) {
    console.error('Processing failed:', err);
    return res.status(422).json({ success: false, error: 'Gagal memproses kode.' });
  }
};

api/health.js:
'use strict';

module.exports = (req, res) => {
  res.status(200).json({
    success: true,
    service: 'JS Deobfuscator',
    version: '0.2.0',
  });
};

lib/deobfuscate.js:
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

lib/analyzer.js:
'use strict';

const PATTERNS = {
  eval: { regex: /\beval\s*\(/g, description: 'Dynamic eval call' },
  base64_decoder: { regex: /\batob\s*\(/g, description: 'Base64 decoding call' },
  function_constructor: { regex: /\bnew\s+Function\s*\(/g, description: 'Function constructor' },
  string_from_charcode: { regex: /\bString\.fromCharCode\s*\(/g, description: 'Character-code conversion' },
  hex_escape: { regex: /\\x[0-9a-fA-F]{2}/g, description: 'Hexadecimal escape' },
  unicode_escape: { regex: /\\u[0-9a-fA-F]{4}/g, description: 'Unicode escape' },
  hex_number: { regex: /\b0x[0-9a-fA-F]+\b/g, description: 'Hexadecimal number' },
  array_index: { regex: /\b[A-Za-z_$][\w$]*\s*\[\s*\d+\s*\]/g, description: 'Numeric array access' },
  string_array_candidate: { regex: /\[\s*(['"])[^'"]+\1\s*,/g, description: 'Possible string array' },
};

function analyze(code) {
  const findings = [];
  for (const [type, { regex, description }] of Object.entries(PATTERNS)) {
    const count = (code.match(regex) || []).length;
    if (count > 0) {
      findings.push({ type, count, description });
    }
  }
  return findings;
}

module.exports = { analyze };

public/
index.html:
<!DOCTYPE html>
<html lang="id">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>JS Deobfuscator</title>
    <link rel="stylesheet" href="/style.css">
</head>
<body>
    <div class="app">
        <aside class="sidebar">
            <div class="brand">
                <div class="brand-icon">JS</div>
                <div>
                    <h2>Deobfuscator</h2>
                    <span>JavaScript Toolkit</span>
                </div>
            </div>

            <div class="sidebar-section">
                <p class="section-label">WORKSPACE</p>
                <a href="/" class="nav-item active">
                    <span>⌘</span> Deobfuscator
                </a>
            </div>

            <div class="sidebar-bottom">
                <div class="status-indicator">
                    <span class="dot"></span>
                    Backend API
                    <span class="online-label">Ready</span>
                </div>
                <p class="version">Version 0.2.0</p>
            </div>
        </aside>

        <main class="main-content">
            <header class="topbar">
                <div>
                    <p class="breadcrumb">Workspace / <span>Deobfuscator</span></p>
                    <h1>JavaScript Deobfuscator</h1>
                    <p class="subtitle">Analyze, decode, and beautify JavaScript code.</p>
                </div>
                <div class="topbar-badge">
                    <span class="dot"></span>
                    System Ready
                </div>
            </header>

            <section class="workspace">
                <div class="panel editor-panel">
                    <div class="panel-header">
                        <div class="panel-title">
                            <span class="file-icon">JS</span>
                            <div>
                                <h3>Input Code</h3>
                                <p>Paste your obfuscated JavaScript here</p>
                            </div>
                        </div>
                        <button class="secondary-btn" id="clearBtn">Clear</button>
                    </div>

                    <textarea
                        id="inputCode"
                        spellcheck="false"
                        placeholder="// Paste your JavaScript code here...

var _0x1234 = '\x48\x65\x6c\x6c\x6f';
console.log(_0x1234);"
                    ></textarea>

                    <div class="editor-footer">
                        <span id="inputCount">0 characters</span>
                        <span>JavaScript</span>
                    </div>
                </div>

                <div class="action-area">
                    <button class="run-btn" id="runBtn">
                        <span>✦</span>
                        <span id="runBtnText">Deobfuscate Code</span>
                    </button>
                    <p id="statusText">Ready to process your code</p>
                </div>

                <div class="panel output-panel">
                    <div class="panel-header">
                        <div class="panel-title">
                            <div class="output-icon">✓</div>
                            <div>
                                <h3>Output Code</h3>
                                <p>Processed JavaScript result</p>
                            </div>
                        </div>
                        <button class="secondary-btn" id="copyBtn">Copy Output</button>
                    </div>

                    <textarea
                        id="outputCode"
                        spellcheck="false"
                        readonly
                        placeholder="// Your deobfuscated code will appear here..."
                    ></textarea>

                    <div class="editor-footer">
                        <span id="outputCount">0 characters</span>
                        <span>JavaScript</span>
                    </div>
                </div>

                <section class="analysis-panel">
                    <div class="analysis-heading">
                        <div>
                            <h3>Code Analysis</h3>
                            <p>Patterns detected in the input code</p>
                        </div>
                        <span class="analysis-tag" id="detectionCount">0 detections</span>
                    </div>

                    <div id="findings" class="findings">
                        <div class="empty-state">
                            No analysis available yet.
                        </div>
                    </div>
                </section>

script.js:
const inputCode = document.getElementById("inputCode");
const outputCode = document.getElementById("outputCode");

const runBtn = document.getElementById("runBtn");
const runBtnText = document.getElementById("runBtnText");
const clearBtn = document.getElementById("clearBtn");
const copyBtn = document.getElementById("copyBtn");

const inputCount = document.getElementById("inputCount");
const outputCount = document.getElementById("outputCount");
const statusText = document.getElementById("statusText");

const findingsContainer = document.getElementById("findings");
const detectionCount = document.getElementById("detectionCount");


function updateCharacterCount() {
    inputCount.textContent = `${inputCode.value.length} characters`;
    outputCount.textContent = `${outputCode.value.length} characters`;
}


function setStatus(message, type = "normal") {
    statusText.textContent = message;

    if (type === "error") {
        statusText.style.color = "#ff6b78";
    } else if (type === "success") {
        statusText.style.color = "#48d597";
    } else {
        statusText.style.color = "#858596";
    }
}


function renderFindings(findings) {
    findingsContainer.replaceChildren();

    if (!Array.isArray(findings) || findings.length === 0) {
        const empty = document.createElement("div");
        empty.className = "empty-state";
        empty.textContent = "No suspicious patterns detected.";
        findingsContainer.appendChild(empty);

        detectionCount.textContent = "0 detections";
        return;
    }

    let total = 0;

    findings.forEach((finding) => {
        total += Number(finding.count) || 0;

        const item = document.createElement("div");
        item.className = "finding-item";

        const title = document.createElement("strong");
        title.textContent = finding.description || finding.type || "Unknown";

        const detail = document.createElement("span");
        detail.textContent = `${finding.count} occurrence(s)`;

        item.appendChild(title);
        item.appendChild(detail);

        findingsContainer.appendChild(item);
    });

    detectionCount.textContent = `${total} detections`;
}


async function deobfuscateCode() {
    const code = inputCode.value;

    if (!code.trim()) {
        setStatus("Please enter JavaScript code first.", "error");
        return;
    }

    runBtn.disabled = true;
    runBtnText.textContent = "Processing...";
    setStatus("Analyzing your JavaScript code...");

    try {
        const response = await fetch("/api/deobfuscate", {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                code: code
            })
        });

        const result = await response.json();

        if (!response.ok) {
            throw new Error(result.error || "Request failed.");
        }

        outputCode.value = result.output || "";
        renderFindings(result.findings || []);

        updateCharacterCount();

        setStatus("Processing completed successfully.", "success");

    } catch (error) {
        console.error("Deobfuscation error:", error);
        setStatus(error.message || "Something went wrong.", "error");

    } finally {
        runBtn.disabled = false;
        runBtnText.textContent = "Deobfuscate Code";
    }
}


// Event listeners

runBtn.addEventListener("click", deobfuscateCode);


clearBtn.addEventListener("click", () => {
    inputCode.value = "";
    outputCode.value = "";

    renderFindings([]);
    updateCharacterCount();

    setStatus("Editor cleared.");
});


copyBtn.addEventListener("click", async () => {
    if (!outputCode.value) {
        setStatus("There is no output to copy.", "error");
        return;
    }

    try {
        await navigator.clipboard.writeText(outputCode.value);
        setStatus("Output copied to clipboard.", "success");
    } catch (error) {
        setStatus("Could not access clipboard.", "error");
    }
});


inputCode.addEventListener("input", updateCharacterCount);
outputCode.addEventListener("input", updateCharacterCount);


// Initial state
updateCharacterCount();
renderFindings([]);

style.css:
@import url('https://fonts.googleapis.com/css2?family=DM+Mono:wght@400;500&family=Inter:wght@400;500;600;700;800&display=swap');

:root {
    --bg: #0b0b10;
    --sidebar: #101017;
    --panel: #13131c;
    --panel-light: #191923;
    --border: #252532;
    --text: #eeeeF5;
    --muted: #858596;
    --purple: #9065ff;
    --purple-light: #aa8cff;
    --green: #48d597;
    --red: #ff6b78;
}

* {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
}

body {
    background: var(--bg);
    color: var(--text);
    font-family: 'Inter', sans-serif;
    min-height: 100vh;
}

button, textarea {
    font: inherit;
}

.app {
    display: flex;
    min-height: 100vh;
}

/* Sidebar */

.sidebar {
    width: 245px;
    background: var(--sidebar);
    border-right: 1px solid var(--border);
    padding: 25px 17px;
    display: flex;
    flex-direction: column;
    flex-shrink: 0;
}

.brand {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 0 8px 35px;
}

.brand-icon {
    width: 39px;
    height: 39px;
    border-radius: 11px;
    background: linear-gradient(135deg, #a17aff, #6941d9);
    display: grid;
    place-items: center;
    font-size: 13px;
    font-weight: 800;
    box-shadow: 0 4px 20px #9065ff35;
}

.brand h2 {
    font-size: 14px;
    font-weight: 700;
}

.brand span {
    font-size: 10px;
    color: var(--muted);
}

.section-label {
    color: #656575;
    font-size: 10px;
    font-weight: 700;
    letter-spacing: 1.2px;
    padding: 0 10px 12px;
}

.nav-item {
    display: flex;
    align-items: center;
    gap: 11px;
    padding: 12px;
    color: var(--muted);
    text-decoration: none;
    border-radius: 8px;
    font-size: 12px;
}

.nav-item.active {
    background: #9065ff18;
    color: var(--purple-light);
    border: 1px solid #9065ff25;
}

.sidebar-bottom {
    margin-top: auto;
}

.status-indicator {
    border: 1px solid var(--border);
    background: var(--panel);
    padding: 12px 10px;
    border-radius: 9px;
    font-size: 10px;
    display: flex;
    align-items: center;
    gap: 8px;
}

.dot {
    width: 7px;
    height: 7px;
    background: var(--green);
    border-radius: 50%;
    display: inline-block;
    box-shadow: 0 0 9px #48d59770;
}

.online-label {
    margin-left: auto;
    color: var(--green);
}

.version {
    color: #656575;
    font-size: 10px;
    padding: 14px 3px 0;
}

/* Main */

.main-content {
    flex: 1;
    min-width: 0;
    padding: 35px 5%;
    max-width: 1600px;
    margin: 0 auto;
    width: 100%;
}

.topbar {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    gap: 20px;
    margin-bottom: 32px;
}

.breadcrumb {
    font-size: 11px;
    color: var(--muted);
    margin-bottom: 12px;
}

.breadcrumb span {
    color: var(--purple-light);
}

.topbar h1 {
    font-size: 25px;
    letter-spacing: -0.8px;
}

.subtitle {
    color: var(--muted);
    font-size: 12px;
    margin-top: 8px;
}

.topbar-badge {
    border: 1px solid #48d59730;
    background: #48d5970c;
    color: var(--green);
    padding: 9px 12px;
    border-radius: 20px;
    font-size: 10px;
    display: flex;
    align-items: center;
    gap: 8px;
}

/* Panels */

.workspace {
    display: flex;
    flex-direction: column;
    gap: 17px;
}

.panel {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 12px;
    overflow: hidden;
}

.panel-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 17px 19px;
    border-bottom: 1px solid var(--border);
}

.panel-title {
    display: flex;
    align-items: center;
    gap: 11px;
}

.file-icon {
    background: #9065ff20;
    color: var(--purple-light);
    padding: 7px;
    border-radius: 6px;
    font-size: 9px;
    font-weight: 800;
}

.output-icon {
    background: #48d59718;
    color: var(--green);
    width: 28px;
    height: 28px;
    display: grid;
    place-items: center;
    border-radius: 7px;
    font-size: 13px;
}

.panel-title h3 {
    font-size: 12px;
    font-weight: 600;
}

.panel-title p {
    font-size: 10px;
    color: var(--muted);
    margin-top: 4px;
}

.secondary-btn {
    background: var(--panel-light);
    color: #c5c5d2;
    border: 1px solid var(--border);
    border-radius: 7px;
    padding: 8px 12px;
    font-size: 10px;
    cursor: pointer;
    transition: 0.2s;
}

.secondary-btn:hover {
    border-color: var(--purple);
    color: white;
}

textarea {
    width: 100%;
    min-height: 230px;
    display: block;
    resize: vertical;
    background: transparent;
    color: #d7d3e8;
    border: none;
    outline: none;
    padding: 20px;
    font-family: 'DM Mono', monospace;
    font-size: 12px;
    line-height: 1.8;
    tab-size: 4;
}

textarea::placeholder {
    color: #555565;
}

#outputCode {
    color: #b8e6cf;
}

.editor-footer {
    display: flex;
    justify-content: space-between;
    padding: 10px 19px;
    border-top: 1px solid var(--border);
    color: #696979;
    font-size: 9px;
}

/* Action */

.action-area {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 9px;
    padding: 3px 0;
}

.run-btn {
    background: linear-gradient(135deg, #9a72ff, #7045df);
    color: white;
    border: none;
    border-radius: 8px;
    padding: 12px 23px;
    font-size: 11px;
    font-weight: 700;
    cursor: pointer;
    display: flex;
    align-items: center;
    gap: 9px;
    box-shadow: 0 5px 22px #9065ff30;
    transition: 0.2s;
}

.run-btn:hover {
    transform: translateY(-2px);
    box-shadow: 0 7px 25px #9065ff50;
}

.run-btn:disabled {
    opacity: 0.6;
    cursor: not-allowed;
    transform: none;
}

#statusText {
    color: var(--muted);
    font-size: 10px;
}

/* Analysis */

.analysis-panel {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 19px;
}

.analysis-heading {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 15px;
    margin-bottom: 18px;
}

.analysis-heading h3 {
    font-size: 12px;
}

.analysis-heading p {
    color: var(--muted);
    font-size: 10px;
    margin-top: 5px;
}

.analysis-tag {
    font-size: 9px;
    color: var(--purple-light);
    background: #9065ff18;
    padding: 7px 10px;
    border-radius: 20px;
}

.findings {
    display: flex;
    flex-wrap: wrap;
    gap: 9px;
}

.empty-state {
    color: #777788;
    font-size: 11px;
}

.finding-item {
    background: var(--panel-light);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 10px 12px;
    min-width: 140px;
}

.finding-item strong {
    display: block;
    font-size: 10px;
    color: var(--purple-light);
    margin-bottom: 5px;
}

.finding-item span {
    font-size: 9px;
    color: var(--muted);
}

.footer {
    display: flex;
    justify-content: space-between;
    color: #555565;
    font-size: 9px;
    margin-top: 35px;
    padding: 15px 0;
    border-top: 1px solid var(--border);
}

/* Responsive */

@media (max-width: 760px) {
    .sidebar {
        display: none;
    }

    .main-content {
        padding: 25px 16px;
    }

    .topbar {
        flex-direction: column;
    }

    .topbar h1 {
        font-size: 21px;
    }

    textarea {
        min-height: 190px;
    }
}
