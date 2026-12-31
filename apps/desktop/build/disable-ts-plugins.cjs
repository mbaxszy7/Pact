'use strict'

// TLS forks the verified tsserver.js with NODE_OPTIONS inherited. Its _tsserver.js
// uses this same CommonJS singleton as the project service host.
const path = require('node:path')
if (path.basename(process.argv[1] ?? '') === 'tsserver.js') {
  const { sys } = require(path.join(path.dirname(process.argv[1]), 'typescript.js'))
  for (const key of ['require', 'importPlugin']) {
    Object.defineProperty(sys, key, { value: undefined, writable: false, configurable: false })
  }
}
