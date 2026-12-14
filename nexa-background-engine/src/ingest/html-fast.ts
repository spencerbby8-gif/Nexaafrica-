// Semantics-preserving fast path for the app's `htmlToMarkdown`.
//
// WHY THIS EXISTS
// The original implementation (ported verbatim into normalize.ts as
// `htmlToMarkdown`) mutates a parsed DOM: for 14 block tags it runs
// `querySelectorAll(tag)` then `insertAdjacentHTML('beforebegin', '\n\n')` /
// `afterend`, then replaces anchors (`a[href^=http]`), strong/b, em/i. Measured
// on Node 22 that DOM-mutation phase is 10-23 ms for a single large job
// description (css-select re-walks the tree per tag and the sibling array
// splices are quadratic), which on the Workers Free plan (10 ms CPU per
// Workflow step) would blow the step budget for a single item.
//
// WHAT THIS DOES
// It parses with the SAME parser and options, then computes the same final
// text with one O(n) walk, emulating the original phase order exactly:
//   strip  ->  block inserts  ->  anchors  ->  strong/b  ->  em/i
// Replacement strings are emitted as raw text exactly like the original's
// `replaceWith(string)` path for strings that contain no "<" (for such a
// string the parser produces a single TextNode whose rawText is the string;
// `<` in a replacement would re-parse as markup, so those inputs are handed
// back to the reference implementation as `null`).
//
// PARITY
// test/unit/ingest-parity.test.ts asserts byte equality against the app's own
// lib/ingest/normalize.ts implementation on every item of the captured feeds
// (thousands of real job descriptions) plus a synthetic adversarial corpus.

import he from 'he'
import { parse, TextNode } from 'node-html-parser'
import { htmlToMarkdown as htmlToMarkdownReference } from './normalize'

interface HtmlNode {
  nodeType: number
  rawTagName?: string | null
  rawText?: string
  childNodes?: HtmlNode[]
  getAttribute?: (name: string) => string | undefined
}

const PARSE_OPTIONS = {
  blockTextElements: { script: false, style: false, pre: false },
  comment: false,
}

const STRIP_TAGS = new Set(['script', 'style', 'noscript', 'iframe', 'form', 'button'])
// Block tags that get "\n\n" inserted before and after.
const NEWLINE_BLOCK_TAGS = new Set([
  'p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'tr', 'ul', 'ol',
])
const BOLD_TAGS = new Set(['strong', 'b'])
const EM_TAGS = new Set(['em', 'i'])

/** Decode raw text exactly like node-html-parser's `Node.text` getter. */
function decodeRaw(raw: string): string {
  return new TextNode(raw, null).text
}

/**
 * Returns the markdown-ish text identical to the reference algorithm, or
 * `null` when the input needs the reference implementation.
 */
export function htmlToMarkdownFast(html: string): string | null {
  let needsSlow = false

  // `stage` = highest replacement phase already applied to surrounding nodes:
  //   0: block inserts only        1: + anchors
  //   2: + strong/b                3: + em/i
  const renderChildren = (children: HtmlNode[] | undefined, stage: number): string => {
    if (!children || children.length === 0) return ''
    let out = ''
    for (let i = 0; i < children.length; i++) out += renderNode(children[i], stage)
    return out
  }

  const renderNode = (node: HtmlNode, stage: number): string => {
    if (needsSlow) return ''
    if (node.nodeType === 3) return node.rawText ?? ''
    if (node.nodeType !== 1) {
      needsSlow = true
      return ''
    }
    const tag = (node.rawTagName || '').toLowerCase()
    if (STRIP_TAGS.has(tag)) return ''
    if (tag === 'br') return '\n' // void element: original does replaceWith('\n')

    if (stage >= 1 && tag === 'a') {
      const href = node.getAttribute ? node.getAttribute('href') : undefined
      if (href && href.startsWith('http')) {
        // At anchor time only block inserts exist inside the subtree.
        const text = decodeRaw(renderChildren(node.childNodes, 0)).trim()
        if (text) {
          const rep = '[' + text + '](' + href + ')'
          if (rep.indexOf('<') >= 0) {
            needsSlow = true
            return ''
          }
          return rep
        }
      }
    }

    if (stage >= 2 && BOLD_TAGS.has(tag)) {
      // Bold time: anchors are already replaced inside the subtree.
      const text = decodeRaw(renderChildren(node.childNodes, 1)).trim()
      if (text) {
        const rep = '**' + text + '**'
        if (rep.indexOf('<') >= 0) {
          needsSlow = true
          return ''
        }
        return rep
      }
    }

    if (stage >= 3 && EM_TAGS.has(tag)) {
      // Emphasis time: anchors + bold already replaced inside the subtree.
      const text = decodeRaw(renderChildren(node.childNodes, 2)).trim()
      if (text) {
        const rep = '_' + text + '_'
        if (rep.indexOf('<') >= 0) {
          needsSlow = true
          return ''
        }
        return rep
      }
    }

    let prefix = ''
    let suffix = ''
    if (tag === 'li') {
      prefix = '- '
      suffix = '\n'
    } else if (NEWLINE_BLOCK_TAGS.has(tag)) {
      prefix = '\n\n'
      suffix = '\n\n'
    }
    return prefix + renderChildren(node.childNodes, stage) + suffix
  }

  const decoded = he.decode(html)
  const root = parse(decoded, PARSE_OPTIONS as never) as unknown as HtmlNode
  const raw = renderNode(root, 3)
  if (needsSlow) return null
  // Same final step as the reference: `root.text` === decode(concat(rawText)),
  // followed by the reference's exact cleanup pipeline (normalize.ts).
  const text = decodeRaw(raw)
  if (!text) return null // `root.text || root.innerText || ''` fallback: delegate
  return text
    // eslint-disable-next-line no-control-regex -- reference strips NUL bytes
    .replace(/\u0000/g, '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * Drop-in replacement for the reference `htmlToMarkdown` used by the Worker's
 * ingestion pipeline: identical output, O(n) instead of quadratic DOM edits.
 * Falls back to the untouched reference implementation whenever the fast path
 * declines an input.
 */
export function htmlToMarkdownAuto(html: string | null | undefined): string {
  if (!html) return ''
  try {
    const fast = htmlToMarkdownFast(html)
    if (fast !== null) return fast
  } catch {
    // fall through to the reference implementation
  }
  return htmlToMarkdownReference(html)
}
