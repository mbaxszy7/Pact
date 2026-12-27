import { randomUUID } from 'node:crypto'

import { PACT_MCP_SERVER_NAMES, type PactMcpServerName } from '@pact/contracts'

export interface ResolvedPeerEndpoint {
  readonly tier: PactMcpServerName
  readonly sideChat: boolean
}

export class PactPeerEndpoints {
  private readonly tokens = {
    lead: randomUUID().replaceAll('-', ''),
    leadSideChat: randomUUID().replaceAll('-', ''),
    specialistReview: randomUUID().replaceAll('-', ''),
    specialistReviewSideChat: randomUUID().replaceAll('-', ''),
    specialistDirect: randomUUID().replaceAll('-', ''),
    specialistDirectSideChat: randomUUID().replaceAll('-', ''),
    specialistSource: randomUUID().replaceAll('-', ''),
    specialistSourceSideChat: randomUUID().replaceAll('-', ''),
  } as const
  endpointUrl(origin: string, serverTier?: PactMcpServerName, sideChat = false): string {
    if (!serverTier) return `${origin}/${this.tokens.lead}`
    if (serverTier === PACT_MCP_SERVER_NAMES.lead) {
      return `${origin}/${sideChat ? this.tokens.leadSideChat : this.tokens.lead}/${serverTier}`
    }
    if (serverTier === PACT_MCP_SERVER_NAMES.specialistReview) {
      return `${origin}/${sideChat ? this.tokens.specialistReviewSideChat : this.tokens.specialistReview}/${serverTier}`
    }
    if (serverTier === PACT_MCP_SERVER_NAMES.specialistDirect) {
      return `${origin}/${sideChat ? this.tokens.specialistDirectSideChat : this.tokens.specialistDirect}/${serverTier}`
    }
    return `${origin}/${sideChat ? this.tokens.specialistSourceSideChat : this.tokens.specialistSource}/${serverTier}`
  }

  resolveEndpoint(
    url: string | undefined,
    boundTurn: string | undefined,
  ): ResolvedPeerEndpoint | undefined {
    if (!url) return undefined
    if (url === `/${this.tokens.lead}/${PACT_MCP_SERVER_NAMES.lead}`) {
      return { tier: PACT_MCP_SERVER_NAMES.lead, sideChat: false }
    }
    if (url === `/${this.tokens.leadSideChat}/${PACT_MCP_SERVER_NAMES.lead}`) {
      return { tier: PACT_MCP_SERVER_NAMES.lead, sideChat: true }
    }
    if (url === `/${this.tokens.specialistReview}/${PACT_MCP_SERVER_NAMES.specialistReview}`) {
      return { tier: PACT_MCP_SERVER_NAMES.specialistReview, sideChat: false }
    }
    if (
      url === `/${this.tokens.specialistReviewSideChat}/${PACT_MCP_SERVER_NAMES.specialistReview}`
    ) {
      return { tier: PACT_MCP_SERVER_NAMES.specialistReview, sideChat: true }
    }
    if (url === `/${this.tokens.specialistDirect}/${PACT_MCP_SERVER_NAMES.specialistDirect}`) {
      return { tier: PACT_MCP_SERVER_NAMES.specialistDirect, sideChat: false }
    }
    if (
      url === `/${this.tokens.specialistDirectSideChat}/${PACT_MCP_SERVER_NAMES.specialistDirect}`
    ) {
      return { tier: PACT_MCP_SERVER_NAMES.specialistDirect, sideChat: true }
    }
    if (url === `/${this.tokens.specialistSource}/${PACT_MCP_SERVER_NAMES.specialistSource}`) {
      return { tier: PACT_MCP_SERVER_NAMES.specialistSource, sideChat: false }
    }
    if (
      url === `/${this.tokens.specialistSourceSideChat}/${PACT_MCP_SERVER_NAMES.specialistSource}`
    ) {
      return { tier: PACT_MCP_SERVER_NAMES.specialistSource, sideChat: true }
    }
    if (
      url === `/${this.tokens.lead}` ||
      (boundTurn !== undefined && url === `/${this.tokens.lead}/${boundTurn}`)
    ) {
      return {
        tier: PACT_MCP_SERVER_NAMES.lead,
        sideChat: false,
      }
    }
    return undefined
  }
}
