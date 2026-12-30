import { join } from 'node:path'

import { inspectCodeIntelligenceResources } from './code-intelligence-resource.mjs'

export default async function afterSign(context) {
  const arch = context.arch === 1 ? 'x64' : context.arch === 3 ? 'arm64' : undefined
  if (!arch) throw new Error('Unsupported code intelligence target')
  const platform = context.electronPlatformName
  const resources =
    platform === 'darwin'
      ? join(
          context.appOutDir,
          context.packager.appInfo.productFilename + '.app',
          'Contents/Resources',
        )
      : join(context.appOutDir, 'resources')
  await inspectCodeIntelligenceResources(join(resources, 'native'), platform, arch, {
    postSign: true,
  })
}
