/**
 * Project-specific Oxlint rules enforcing Pact architecture invariants:
 * - pact/no-async-transaction-callback: better-sqlite3 / Drizzle transactions are synchronous;
 *   an async callback commits on the first await and leaks subsequent writes outside the txn.
 * - pact/no-real-time-wait-in-deterministic-tests: deterministic FSM/interleaving test suites
 *   must use injected clocks/schedulers rather than real-time timers.
 * - pact/no-ambient-intl-locale: Renderer UI must route Intl and toLocale* formatting
 *   through @pact/i18n formatters rather than ambient OS locale or hardcoded locale strings.
 */

function isAsyncFunctionNode(node) {
  return (
    node != null &&
    (node.type === 'ArrowFunctionExpression' || node.type === 'FunctionExpression') &&
    node.async === true
  )
}

function getCalleePropertyName(callee) {
  if (!callee) return undefined
  if (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.property?.type === 'Identifier'
  ) {
    return callee.property.name
  }
  if (callee.type === 'ChainExpression') {
    return getCalleePropertyName(callee.expression)
  }
  return undefined
}

const noAsyncTransactionCallback = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow async callbacks in synchronous SQLite/Drizzle .transaction() calls.',
    },
    schema: [],
  },
  create(context) {
    return {
      CallExpression(node) {
        if (getCalleePropertyName(node.callee) !== 'transaction') return
        const firstArg = node.arguments?.[0]
        if (!isAsyncFunctionNode(firstArg)) return
        context.report({
          node: firstArg,
          message:
            'Synchronous better-sqlite3/Drizzle transaction() callbacks must not be async; the first await commits the transaction prematurely.',
        })
      },
    }
  },
}

const noRealTimeWaitInDeterministicTests = {
  meta: {
    type: 'problem',
    docs: {
      description: 'Disallow setTimeout/setInterval in deterministic state-machine test suites.',
    },
    schema: [],
  },
  create(context) {
    return {
      CallExpression(node) {
        const callee = node.callee
        const name = callee?.type === 'Identifier' ? callee.name : getCalleePropertyName(callee)
        if (name !== 'setTimeout' && name !== 'setInterval') return
        context.report({
          node,
          message:
            'Deterministic test suites must use injected clocks or synchronous schedulers instead of real-time timers.',
        })
      },
    }
  },
}

const INTL_FORMATTER_CONSTRUCTORS = new Set([
  'Collator',
  'DateTimeFormat',
  'DisplayNames',
  'DurationFormat',
  'ListFormat',
  'NumberFormat',
  'PluralRules',
  'RelativeTimeFormat',
  'Segmenter',
])

const TO_LOCALE_METHODS = new Set(['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString'])

function isAmbientOrHardcodedLocaleArg(arg) {
  if (!arg) return true
  if (arg.type === 'Identifier' && arg.name === 'undefined') return true
  if (arg.type === 'UnaryExpression' && arg.operator === 'void') return true
  if (arg.type === 'Literal' && (arg.value === null || typeof arg.value === 'string')) return true
  if (arg.type === 'TemplateLiteral' && (arg.expressions?.length ?? 0) === 0) return true
  if (arg.type === 'ArrayExpression') {
    const elements = arg.elements ?? []
    if (elements.length === 0) return true
    return elements.every((element) => isAmbientOrHardcodedLocaleArg(element))
  }
  return false
}

function getIntlFormatterName(callee) {
  if (!callee) return undefined
  if (callee.type === 'ChainExpression') return getIntlFormatterName(callee.expression)
  if (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.object?.type === 'Identifier' &&
    callee.object.name === 'Intl' &&
    callee.property?.type === 'Identifier' &&
    INTL_FORMATTER_CONSTRUCTORS.has(callee.property.name)
  ) {
    return callee.property.name
  }
  return undefined
}

const noAmbientIntlLocale = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow ambient (missing/undefined/[]) or hardcoded literal locale tags in Intl constructors and toLocale*String calls inside Renderer.',
    },
    schema: [],
  },
  create(context) {
    const checkIntlNode = (node) => {
      const formatter = getIntlFormatterName(node.callee)
      if (!formatter) return
      const firstArg = node.arguments?.[0]
      if (!isAmbientOrHardcodedLocaleArg(firstArg)) return
      context.report({
        node,
        message: `Do not call Intl.${formatter} with an ambient or hardcoded locale in Renderer; use @pact/i18n createFormatters(locale).`,
      })
    }

    return {
      NewExpression: checkIntlNode,
      CallExpression(node) {
        if (getIntlFormatterName(node.callee)) {
          checkIntlNode(node)
          return
        }
        const methodName = getCalleePropertyName(node.callee)
        if (!methodName || !TO_LOCALE_METHODS.has(methodName)) return
        const firstArg = node.arguments?.[0]
        if (!isAmbientOrHardcodedLocaleArg(firstArg)) return
        context.report({
          node,
          message: `Do not call ${methodName}() with an ambient or hardcoded locale in Renderer; use @pact/i18n createFormatters(locale).`,
        })
      },
    }
  },
}

const pactPlugin = {
  meta: {
    name: 'pact',
  },
  rules: {
    'no-async-transaction-callback': noAsyncTransactionCallback,
    'no-real-time-wait-in-deterministic-tests': noRealTimeWaitInDeterministicTests,
    'no-ambient-intl-locale': noAmbientIntlLocale,
  },
}

export default pactPlugin
