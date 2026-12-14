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