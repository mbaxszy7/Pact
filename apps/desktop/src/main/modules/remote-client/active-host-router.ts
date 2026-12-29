import {
  ActiveHostRouter as PortableRouter,
  type ActiveHostRouterOptions as PortableOptions,
  type WorkspaceRpcClient,
} from '@pact/remote-client'

import type { UtilityProcessClient } from '../../utility-process/client'
import type { RemoteHostService } from '../remote-host/remote-host-service'

import { createNodeAeadChannel } from '../remote-host/crypto'
import { desktopRelayWebSocket } from './relay-websocket'
import { uploadLocalImageFiles } from './remote-image-upload'

export { REMOTE_WORKSPACE_RPC_METHODS } from '@pact/remote-client'
export type ActiveHostRouterOptions = Pick<
  PortableOptions,
  | 'onWorkspaceSwitched'
  | 'onInterestsResyncNeeded'
  | 'onRemoteMediaInvalidated'
  | 'recordDiagnostic'
>

export class ActiveHostRouter extends PortableRouter {
  declare protected readonly localWorkspace: UtilityProcessClient

  constructor(
    localWorkspace: UtilityProcessClient,
    hostService: RemoteHostService,
    options?: ActiveHostRouterOptions,
  ) {
    super({
      ...options,
      localWorkspace,
      hostService,
      authMode: 'header',
      webSocketFactory: desktopRelayWebSocket,
      createAeadChannel: createNodeAeadChannel,
      uploadLocalImageFiles,
    })
  }

  override createRoutedWorkspaceClient(): UtilityProcessClient &
    Pick<WorkspaceRpcClient, 'getRemoteTerminalCapabilities'> {
    return this.routeWorkspace(this.localWorkspace)
  }
}
