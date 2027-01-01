import type * as Code from '@pact/contracts'

import { CODE_INTELLIGENCE_TIMEOUT_MS } from '@pact/contracts'

import { CodeReviewClientMethods } from './code-review-client-methods'

export abstract class CodeIntelligenceClientMethods extends CodeReviewClientMethods {
  subscribeCodeIntelligenceChanged(listener: (event: Code.CodeIntelligenceChanged) => void) {
    return this.transport.subscribeCodeIntelligenceChanged(listener)
  }
  releaseCodeIntelligenceOwner(owner: Code.CodeIntelligenceOwner) {
    return this.transport.callResult(
      { ...owner, type: 'code-intelligence.release-owner.request' },
      'code-intelligence.release-owner.response',
      3000,
      'Unexpected code intelligence owner response.',
    )
  }
  attachCodeIntelligence(
    input: Code.AttachCodeIntelligenceInput,
    owner: Code.CodeIntelligenceOwner,
  ) {
    return this.transport.callResult(
      { ...owner, type: 'code-intelligence.attach.request', input },
      'code-intelligence.attach.response',
      13000,
      'Unexpected code intelligence attach response.',
    )
  }
  releaseCodeIntelligence(
    input: Code.ReleaseCodeIntelligenceInput,
    owner: Code.CodeIntelligenceOwner,
  ) {
    return this.transport.callResult(
      { ...owner, type: 'code-intelligence.release.request', input },
      'code-intelligence.release.response',
      3000,
      'Unexpected code intelligence release response.',
    )
  }
  getCodeIntelligenceStatus(
    input: Code.GetCodeIntelligenceStatusInput,
    owner: Code.CodeIntelligenceOwner,
  ) {
    return this.transport.callResult(
      { ...owner, type: 'code-intelligence.status.request', input },
      'code-intelligence.status.response',
      13000,
      'Unexpected code intelligence status response.',
    )
  }
  reprobeCodeIntelligenceServer(
    input: Code.ReprobeCodeIntelligenceServerInput,
    owner: Code.CodeIntelligenceOwner,
  ) {
    return this.transport.callResult(
      { ...owner, type: 'code-intelligence.reprobe.request', input },
      'code-intelligence.reprobe.response',
      (input.testHandshake || input.restart) && (!input.serverId || input.serverId === 'java')
        ? 33000
        : 23000,
      'Unexpected code intelligence reprobe response.',
    )
  }
  configureCodeIntelligenceServer(
    input: Code.ConfigureCodeIntelligenceServerInput,
    owner: Code.CodeIntelligenceOwner,
  ) {
    return this.transport.callUncertain(
      { ...owner, type: 'code-intelligence.configure.request', input },
      'code-intelligence.configure.response',
      18000,
      'Unexpected code intelligence configure response.',
    )
  }
  syncCodeIntelligenceDocuments(
    input: Code.SyncCodeIntelligenceDocumentsInput,
    owner: Code.CodeIntelligenceOwner,
  ) {
    return this.transport.callResult(
      { ...owner, type: 'code-intelligence.sync.request', input },
      'code-intelligence.sync.response',
      28000,
      'Unexpected code intelligence sync response.',
    )
  }
  queryCodeLocations(input: Code.QueryCodeLocationsInput, owner: Code.CodeIntelligenceOwner) {
    return this.transport.callResult(
      { ...owner, type: 'code-intelligence.locations.request', input },
      'code-intelligence.locations.response',
      CODE_INTELLIGENCE_TIMEOUT_MS.main.locations,
      'Unexpected code intelligence locations response.',
    )
  }
  readCodeHover(input: Code.ReadCodeHoverInput, owner: Code.CodeIntelligenceOwner) {
    return this.transport.callResult(
      { ...owner, type: 'code-intelligence.hover.request', input },
      'code-intelligence.hover.response',
      CODE_INTELLIGENCE_TIMEOUT_MS.main.hover,
      'Unexpected code intelligence hover response.',
    )
  }
  readCodeSymbols(input: Code.ReadCodeSymbolsInput, owner: Code.CodeIntelligenceOwner) {
    return this.transport.callResult(
      { ...owner, type: 'code-intelligence.symbols.request', input },
      'code-intelligence.symbols.response',
      CODE_INTELLIGENCE_TIMEOUT_MS.main.symbols,
      'Unexpected code intelligence symbols response.',
    )
  }
  searchWorkspaceText(input: Code.SearchWorkspaceTextInput, owner: Code.CodeIntelligenceOwner) {
    return this.transport.callResult(
      { ...owner, type: 'code-intelligence.search.request', input },
      'code-intelligence.search.response',
      11000,
      'Unexpected code intelligence search response.',
    )
  }
  readCodeTarget(input: Code.ReadCodeTargetInput, owner: Code.CodeIntelligenceOwner) {
    return this.transport.callResult(
      { ...owner, type: 'code-intelligence.target.request', input },
      'code-intelligence.target.response',
      5000,
      'Unexpected code intelligence target response.',
    )
  }
  cancelCodeIntelligenceRequest(
    input: Code.CancelCodeIntelligenceRequestInput,
    owner: Code.CodeIntelligenceOwner,
  ) {
    return this.transport.callResult(
      { ...owner, type: 'code-intelligence.cancel.request', input },
      'code-intelligence.cancel.response',
      3000,
      'Unexpected code intelligence cancel response.',
    )
  }
}
