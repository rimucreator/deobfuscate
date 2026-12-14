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