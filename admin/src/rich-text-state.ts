import type { AssetRef } from "./media-api"
import type { RichTextConstraints } from "./schemas-api"

export type RichTextMark = "emphasis" | "strong"

export interface RichTextTextNode {
  type: "text"
  text: string
  marks?: RichTextMark[]
}

export interface RichTextLinkNode {
  type: "link"
  href: string
  children: RichTextTextNode[]
}

export interface RichTextEntryLinkNode {
  type: "entry_link"
  target_id: string
  children: RichTextTextNode[]
}

export type RichTextInlineNode = RichTextTextNode | RichTextLinkNode | RichTextEntryLinkNode

export interface RichTextParagraphBlock {
  type: "paragraph"
  children: RichTextInlineNode[]
}

export interface RichTextHeadingBlock {
  type: "heading"
  level: number
  children: RichTextInlineNode[]
}

export interface RichTextListItemNode {
  type: "list_item"
  children: RichTextBlockNode[]
}

export interface RichTextBulletListBlock {
  type: "bullet_list"
  children: RichTextListItemNode[]
}

export interface RichTextOrderedListBlock {
  type: "ordered_list"
  children: RichTextListItemNode[]
}

export type RichTextBlockNode =
  | ({ type: "image" } & AssetRef)
  | RichTextParagraphBlock
  | RichTextHeadingBlock
  | RichTextBulletListBlock
  | RichTextOrderedListBlock

export interface RichTextDocument {
  version: 1
  blocks: RichTextBlockNode[]
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export function normalizeMarks(marks: string[] | undefined): RichTextMark[] | undefined {
  if (!Array.isArray(marks) || marks.length === 0) return undefined
  const allowed = new Set<RichTextMark>()
  for (const m of marks) {
    if (m === "emphasis" || m === "strong") allowed.add(m)
  }
  if (allowed.size === 0) return undefined
  // Blood requires marks sorted ascending lexicographically: ["emphasis", "strong"].
  const sorted: RichTextMark[] = []
  if (allowed.has("emphasis")) sorted.push("emphasis")
  if (allowed.has("strong")) sorted.push("strong")
  return sorted
}

export function makeTextNode(text = "", marks?: RichTextMark[]): RichTextTextNode {
  const normalized = normalizeMarks(marks)
  return normalized ? { type: "text", text, marks: normalized } : { type: "text", text }
}

export function makeParagraphBlock(text = ""): RichTextParagraphBlock {
  return { type: "paragraph", children: [makeTextNode(text)] }
}

export function makeHeadingBlock(level = 2, text = ""): RichTextHeadingBlock {
  return { type: "heading", level, children: [makeTextNode(text)] }
}

export function makeListBlock(type: "bullet_list" | "ordered_list"): RichTextBulletListBlock | RichTextOrderedListBlock {
  return {
    type,
    children: [
      {
        type: "list_item",
        children: [makeParagraphBlock("")],
      },
    ],
  }
}

export function createEmptyRichTextDocument(constraints: RichTextConstraints): RichTextDocument {
  const allowed = constraints.blocks ?? ["paragraph"]
  if (allowed.includes("paragraph")) {
    return { version: 1, blocks: [makeParagraphBlock("")] }
  }
  if (allowed.includes("heading")) {
    return { version: 1, blocks: [makeHeadingBlock(2, "")] }
  }
  if (allowed.includes("bullet_list")) {
    return { version: 1, blocks: [makeListBlock("bullet_list")] }
  }
  if (allowed.includes("ordered_list")) {
    return { version: 1, blocks: [makeListBlock("ordered_list")] }
  }
  return { version: 1, blocks: [] }
}

export function parseRichTextDocument(raw: unknown): RichTextDocument | null {
  if (!isPlainObject(raw) || raw.version !== 1 || !Array.isArray(raw.blocks)) return null
  return raw as unknown as RichTextDocument
}

function scalarLength(text: string): number {
  let count = 0
  for (const _ch of text) count++
  return count
}

function countInlineChars(nodes: unknown[]): number {
  let total = 0
  for (const node of nodes) {
    if (!isPlainObject(node)) continue
    if (node.type === "text" && typeof node.text === "string") {
      total += scalarLength(node.text)
    } else if ((node.type === "link" || node.type === "entry_link") && Array.isArray(node.children)) {
      total += countInlineChars(node.children)
    }
  }
  return total
}

function countBlockChars(blocks: unknown[]): number {
  let total = 0
  for (const block of blocks) {
    if (!isPlainObject(block) || !Array.isArray(block.children)) continue
    if (block.type === "paragraph" || block.type === "heading") {
      total += countInlineChars(block.children)
    } else if (block.type === "bullet_list" || block.type === "ordered_list" || block.type === "list_item") {
      total += countBlockChars(block.children)
    }
  }
  return total
}

export function countRichTextChars(doc: RichTextDocument | null): number {
  if (!doc || !Array.isArray(doc.blocks)) return 0
  return countBlockChars(doc.blocks)
}

/**
 * Client-side check matching Blood's strict `http://` / `https://` allowlist for external rich text links.
 */
export function isValidRichTextHref(href: string): boolean {
  if (href.length === 0 || href.length > 2048) return false
  if (!href.startsWith("http://") && !href.startsWith("https://")) return false
  if (/[\s<>\\"`@\x00-\x1f\x7f]/.test(href)) return false
  try {
    const parsed = new URL(href)
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname.length > 0 && !parsed.username && !parsed.password
  } catch {
    return false
  }
}

export function toggleTextMark(marks: RichTextMark[] | undefined, mark: RichTextMark): RichTextMark[] | undefined {
  const current = new Set(normalizeMarks(marks) ?? [])
  if (current.has(mark)) current.delete(mark)
  else current.add(mark)
  return normalizeMarks(Array.from(current))
}

export function inlineChildrenToTextNodes(children: RichTextInlineNode[]): RichTextTextNode[] {
  const out: RichTextTextNode[] = []
  for (const node of children) {
    if (node.type === "text") {
      out.push(node)
    } else {
      for (const child of node.children) out.push(child)
    }
  }
  return out.length > 0 ? out : [makeTextNode("")]
}
