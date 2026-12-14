'use strict';

module.exports = (req, res) => {
  res.status(200).json({
    success: true,
    service: 'JS Deobfuscator',
    version: '0.2.0',
  });
};