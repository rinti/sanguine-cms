import { AssetEditor, imageTypes, SelectMedia } from "./asset-picker"
import { Fragment, useEffect, useMemo, useState } from "react"
import {
  ArrowDown,
  ArrowUp,
  Bold,
  ExternalLink,
  Heading2,
  Italic,
  Link2,
  List,
  ListOrdered,
  Lock,
  Pilcrow,
  Plus,
  Trash2,
} from "lucide-react"
import { getRichTextConstraints } from "./composer-state"
import { entryDisplayTitle, type EntriesClient, type EntrySummary } from "./entries-api"
import type { FieldErrorMap } from "./entry-form-fields"
import { EntryRefPickerDialog, useResolvedEntries } from "./entry-ref-picker"
import { describeFieldConstraints, pointerToDomId } from "./form-state"
import {
  countRichTextChars,
  createEmptyRichTextDocument,
  isValidRichTextHref,
  makeHeadingBlock,
  makeListBlock,
  makeParagraphBlock,
  makeTextNode,
  parseRichTextDocument,
  toggleTextMark,
  type RichTextBlockNode,
  type RichTextDocument,
  type RichTextInlineNode,
  type RichTextListItemNode,
  type RichTextMark,
  type RichTextTextNode,
} from "./rich-text-state"
import type { PermittedField, RichTextConstraints } from "./schemas-api"

function collectEntryLinkIds(blocks: RichTextBlockNode[], out: string[]) {
  for (const block of blocks) {
    if (block.type === "paragraph" || block.type === "heading") {
      for (const child of block.children) {
        if (child.type === "entry_link" && child.target_id) {
          out.push(child.target_id)
        }
      }
    } else if (block.type === "bullet_list" || block.type === "ordered_list") {
      for (const li of block.children) {
        collectEntryLinkIds(li.children, out)
      }
    }
  }
}

function renderPreviewTextNode(node: RichTextTextNode, key: string) {
  let content: React.ReactNode = node.text
  const marks = node.marks ?? []
  if (marks.includes("emphasis")) content = <em>{content}</em>
  if (marks.includes("strong")) content = <strong>{content}</strong>
  return <Fragment key={key}>{content}</Fragment>
}

function renderPreviewInlines(nodes: RichTextInlineNode[], prefix: string) {
  return nodes.map((node, i) => {
    const key = `${prefix}-${i}`
    if (node.type === "text") {
      return renderPreviewTextNode(node, key)
    }
    if (node.type === "link") {
      const children = node.children.map((t, ti) => renderPreviewTextNode(t, `${key}-t-${ti}`))
      if (isValidRichTextHref(node.href)) {
        return <span key={key} className="rt-preview-link" title={node.href}>
          {children}
        </span>
      }
      return <span key={key} className="rt-preview-link rt-preview-link-invalid" title="Invalid URL">
        {children}
      </span>
    }
    return <span key={key} className="rt-preview-entry-link" title={`Entry: ${node.target_id}`}>
      {node.children.map((t, ti) => renderPreviewTextNode(t, `${key}-e-${ti}`))}
    </span>
  })
}

function renderPreviewBlocks(blocks: RichTextBlockNode[], prefix: string): React.ReactNode {
  return blocks.map((block, i) => {
    const key = `${prefix}-b-${i}`
    if (block.type === "image") {
      return <AssetEditor key={key} value={block} constraints={{ allowed_mime_types: imageTypes }} previewOnly />
    }
    if (block.type === "paragraph") {
      return <p key={key}>{renderPreviewInlines(block.children, key)}</p>
    }
    if (block.type === "heading") {
      const lvl = Math.min(6, Math.max(1, block.level))
      const inner = renderPreviewInlines(block.children, key)
      if (lvl === 1) return <h1 key={key} className="rt-preview-h">{inner}</h1>
      if (lvl === 2) return <h2 key={key} className="rt-preview-h">{inner}</h2>
      if (lvl === 3) return <h3 key={key} className="rt-preview-h">{inner}</h3>
      if (lvl === 4) return <h4 key={key} className="rt-preview-h">{inner}</h4>
      if (lvl === 5) return <h5 key={key} className="rt-preview-h">{inner}</h5>
      return <h6 key={key} className="rt-preview-h">{inner}</h6>
    }
    if (block.type === "bullet_list") {
      return <ul key={key}>
        {block.children.map((li, liIdx) => (
          <li key={`${key}-li-${liIdx}`}>{renderPreviewBlocks(li.children, `${key}-li-${liIdx}`)}</li>
        ))}
      </ul>
    }
    return <ol key={key}>
      {block.children.map((li, liIdx) => (
        <li key={`${key}-li-${liIdx}`}>{renderPreviewBlocks(li.children, `${key}-li-${liIdx}`)}</li>
      ))}
    </ol>
  })
}

interface InlineSegmentsEditorProps {
  childrenNodes: RichTextInlineNode[]
  blockPointer: string
  constraints: RichTextConstraints
  readOnly: boolean
  errors: FieldErrorMap
  resolvedEntries: Record<string, EntrySummary | null | undefined>
  onOpenEntryPicker: (onPicked: (entry: EntrySummary) => void) => void
  onChangeChildren: (next: RichTextInlineNode[], structural: boolean) => void
}

function InlineSegmentsEditor({
  childrenNodes,
  blockPointer,
  constraints,
  readOnly,
  errors,
  resolvedEntries,
  onOpenEntryPicker,
  onChangeChildren,
}: InlineSegmentsEditorProps) {
  const allowStrong = (constraints.marks ?? []).includes("strong")
  const allowEmphasis = (constraints.marks ?? []).includes("emphasis")
  const allowLinks = constraints.links === true
  const allowEntryLinks = constraints.entry_links === true

  function updateChild(idx: number, nextChild: RichTextInlineNode, structural: boolean) {
    const next = [...childrenNodes]
    next[idx] = nextChild
    onChangeChildren(next, structural)
  }

  function removeChild(idx: number) {
    const next = [...childrenNodes]
    next.splice(idx, 1)
    if (next.length === 0) next.push(makeTextNode(""))
    onChangeChildren(next, true)
  }

  function moveChild(idx: number, delta: -1 | 1) {
    const target = idx + delta
    if (target < 0 || target >= childrenNodes.length) return
    const next = [...childrenNodes]
    const [item] = next.splice(idx, 1)
    next.splice(target, 0, item!)
    onChangeChildren(next, true)
  }

  function renderMarkButtons(
    marks: RichTextMark[] | undefined,
    onToggle: (mark: RichTextMark) => void,
    segLabel: string,
  ) {
    if (!allowStrong && !allowEmphasis) return null
    const active = new Set(marks ?? [])
    return <span className="rt-mark-group">
      {allowStrong && (
        <button
          type="button"
          className={`composer-icon-btn rt-mark-btn${active.has("strong") ? " active" : ""}`}
          disabled={readOnly}
          aria-pressed={active.has("strong")}
          aria-label={`Bold (${segLabel})`}
          title="Bold"
          onClick={() => onToggle("strong")}
        >
          <Bold aria-hidden="true" />
        </button>
      )}
      {allowEmphasis && (
        <button
          type="button"
          className={`composer-icon-btn rt-mark-btn${active.has("emphasis") ? " active" : ""}`}
          disabled={readOnly}
          aria-pressed={active.has("emphasis")}
          aria-label={`Italic (${segLabel})`}
          title="Italic"
          onClick={() => onToggle("emphasis")}
        >
          <Italic aria-hidden="true" />
        </button>
      )}
    </span>
  }

  return <div className="rt-inlines">
    {childrenNodes.map((node, idx) => {
      const segPtr = `${blockPointer}/children/${idx}`
      const segDomId = pointerToDomId(segPtr)
      const segError = errors[segPtr]

      if (node.type === "text") {
        const textError = errors[`${segPtr}/text`] || segError
        return <div key={idx} className={`rt-inline-row${textError ? " form-field-invalid" : ""}`}>
          <div className="rt-inline-main">
            <input
              id={segDomId}
              type="text"
              className="rt-text-input"
              value={node.text}
              placeholder="Write plain text…"
              disabled={readOnly}
              aria-label={`Text segment ${idx + 1}`}
              aria-invalid={textError ? "true" : undefined}
              onChange={e => updateChild(idx, makeTextNode(e.target.value, node.marks), false)}
            />
            {renderMarkButtons(
              node.marks,
              mark => updateChild(idx, makeTextNode(node.text, toggleTextMark(node.marks, mark)), true),
              `segment ${idx + 1}`,
            )}
            {!readOnly && childrenNodes.length > 1 && (
              <span className="rt-inline-reorder">
                <button
                  type="button"
                  className="composer-icon-btn"
                  disabled={idx === 0}
                  aria-label={`Move segment ${idx + 1} up`}
                  onClick={() => moveChild(idx, -1)}
                >
                  <ArrowUp aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="composer-icon-btn"
                  disabled={idx === childrenNodes.length - 1}
                  aria-label={`Move segment ${idx + 1} down`}
                  onClick={() => moveChild(idx, 1)}
                >
                  <ArrowDown aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="composer-icon-btn composer-danger-icon-btn"
                  aria-label={`Delete segment ${idx + 1}`}
                  onClick={() => removeChild(idx)}
                >
                  <Trash2 aria-hidden="true" />
                </button>
              </span>
            )}
          </div>
          {textError && <p className="form-field-error" role="alert">{textError}</p>}
        </div>
      }

      if (node.type === "link") {
        const firstText = node.children[0] ?? makeTextNode("")
        const hrefPtr = `${segPtr}/href`
        const hrefDomId = pointerToDomId(hrefPtr)
        const hrefError = errors[hrefPtr] || errors[`${segPtr}/children`] || segError
        const invalidHrefClient = node.href.length > 0 && !isValidRichTextHref(node.href)
        return <div key={idx} id={segDomId} tabIndex={-1} className={`rt-inline-row rt-inline-link${hrefError ? " form-field-invalid" : ""}`}>
          <div className="rt-inline-link-head">
            <span className="form-badge form-badge-kind"><ExternalLink aria-hidden="true" /> External link</span>
            {renderMarkButtons(
              firstText.marks,
              mark => updateChild(idx, {
                ...node,
                children: [makeTextNode(firstText.text, toggleTextMark(firstText.marks, mark))],
              }, true),
              `link ${idx + 1}`,
            )}
            {!readOnly && (
              <span className="rt-inline-reorder">
                {childrenNodes.length > 1 && <>
                  <button
                    type="button"
                    className="composer-icon-btn"
                    disabled={idx === 0}
                    aria-label={`Move link ${idx + 1} up`}
                    onClick={() => moveChild(idx, -1)}
                  >
                    <ArrowUp aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="composer-icon-btn"
                    disabled={idx === childrenNodes.length - 1}
                    aria-label={`Move link ${idx + 1} down`}
                    onClick={() => moveChild(idx, 1)}
                  >
                    <ArrowDown aria-hidden="true" />
                  </button>
                </>}
                <button
                  type="button"
                  className="composer-icon-btn composer-danger-icon-btn"
                  aria-label={`Remove external link ${idx + 1}`}
                  onClick={() => removeChild(idx)}
                >
                  <Trash2 aria-hidden="true" />
                </button>
              </span>
            )}
          </div>
          <div className="rt-inline-link-fields">
            <input
              type="text"
              value={firstText.text}
              placeholder="Link label text"
              disabled={readOnly}
              aria-label={`External link ${idx + 1} text`}
              onChange={e => updateChild(idx, {
                ...node,
                children: [makeTextNode(e.target.value, firstText.marks)],
              }, false)}
            />
            <input
              id={hrefDomId}
              type="url"
              value={node.href}
              placeholder="https://example.com"
              disabled={readOnly}
              aria-label={`External link ${idx + 1} URL`}
              aria-invalid={hrefError || invalidHrefClient ? "true" : undefined}
              onChange={e => updateChild(idx, { ...node, href: e.target.value }, false)}
            />
          </div>
          {invalidHrefClient && !hrefError && (
            <p className="form-field-constraints">Must start with lowercase <code>http://</code> or <code>https://</code>.</p>
          )}
          {hrefError && <p className="form-field-error" role="alert">{hrefError}</p>}
        </div>
      }

      // Internal entry_link
      const firstText = node.children[0] ?? makeTextNode("")
      const targetPtr = `${segPtr}/target_id`
      const targetDomId = pointerToDomId(targetPtr)
      const targetError = errors[targetPtr] || errors[`${segPtr}/children`] || segError
      const targetInfo = node.target_id ? resolvedEntries[node.target_id] : undefined
      return <div key={idx} id={segDomId} tabIndex={-1} className={`rt-inline-row rt-inline-link${targetError ? " form-field-invalid" : ""}`}>
        <div className="rt-inline-link-head">
          <span className="form-badge form-badge-kind"><Link2 aria-hidden="true" /> Entry link</span>
          {renderMarkButtons(
            firstText.marks,
            mark => updateChild(idx, {
              ...node,
              children: [makeTextNode(firstText.text, toggleTextMark(firstText.marks, mark))],
            }, true),
            `entry link ${idx + 1}`,
          )}
          {!readOnly && (
            <span className="rt-inline-reorder">
              {childrenNodes.length > 1 && <>
                <button
                  type="button"
                  className="composer-icon-btn"
                  disabled={idx === 0}
                  aria-label={`Move entry link ${idx + 1} up`}
                  onClick={() => moveChild(idx, -1)}
                >
                  <ArrowUp aria-hidden="true" />
                </button>
                <button
                  type="button"
                  className="composer-icon-btn"
                  disabled={idx === childrenNodes.length - 1}
                  aria-label={`Move entry link ${idx + 1} down`}
                  onClick={() => moveChild(idx, 1)}
                >
                  <ArrowDown aria-hidden="true" />
                </button>
              </>}
              <button
                type="button"
                className="composer-icon-btn composer-danger-icon-btn"
                aria-label={`Remove entry link ${idx + 1}`}
                onClick={() => removeChild(idx)}
              >
                <Trash2 aria-hidden="true" />
              </button>
            </span>
          )}
        </div>
        <div className="rt-inline-link-fields">
          <input
            type="text"
            value={firstText.text}
            placeholder="Link label text"
            disabled={readOnly}
            aria-label={`Entry link ${idx + 1} text`}
            onChange={e => updateChild(idx, {
              ...node,
              children: [makeTextNode(e.target.value, firstText.marks)],
            }, false)}
          />
          <div className="rt-entry-link-target" id={targetDomId} tabIndex={-1}>
            <span className="rt-entry-link-summary">
              {node.target_id ? (
                <>
                  <strong>
                    <bdi>
                      {targetInfo === undefined
                        ? "Loading…"
                        : targetInfo === null
                          ? "Unavailable entry"
                          : entryDisplayTitle(targetInfo)}
                    </bdi>
                  </strong>{" "}
                  <code>{node.target_id}</code>
                </>
              ) : (
                <span className="form-muted">No target entry chosen</span>
              )}
            </span>
            {!readOnly && (
              <button
                type="button"
                className="entries-small-btn"
                onClick={() => onOpenEntryPicker(entry => {
                  const nextText = firstText.text.trim() ? firstText.text : entryDisplayTitle(entry)
                  updateChild(idx, {
                    type: "entry_link",
                    target_id: entry.id,
                    children: [makeTextNode(nextText, firstText.marks)],
                  }, true)
                })}
              >
                {node.target_id ? "Change target" : "Choose entry"}
              </button>
            )}
          </div>
        </div>
        {targetError && <p className="form-field-error" role="alert">{targetError}</p>}
      </div>
    })}

    {!readOnly && (
      <div className="rt-inline-add-bar">
        <button
          type="button"
          className="entries-small-btn"
          onClick={() => onChangeChildren([...childrenNodes, makeTextNode("")], true)}
        >
          <Plus aria-hidden="true" /> Text span
        </button>
        {allowLinks && (
          <button
            type="button"
            className="entries-small-btn"
            onClick={() => onChangeChildren([
              ...childrenNodes,
              { type: "link", href: "https://", children: [makeTextNode("")] },
            ], true)}
          >
            <ExternalLink aria-hidden="true" /> External link
          </button>
        )}
        {allowEntryLinks && (
          <button
            type="button"
            className="entries-small-btn"
            onClick={() => onOpenEntryPicker(entry => {
              onChangeChildren([
                ...childrenNodes,
                {
                  type: "entry_link",
                  target_id: entry.id,
                  children: [makeTextNode(entryDisplayTitle(entry))],
                },
              ], true)
            })}
          >
            <Link2 aria-hidden="true" /> Entry link
          </button>
        )}
      </div>
    )}
  </div>
}

interface BlocksListEditorProps {
  blocks: RichTextBlockNode[]
  basePointer: string
  parentDepth: number
  constraints: RichTextConstraints
  readOnly: boolean
  errors: FieldErrorMap
  resolvedEntries: Record<string, EntrySummary | null | undefined>
  onOpenEntryPicker: (onPicked: (entry: EntrySummary) => void) => void
  onChangeBlocks: (next: RichTextBlockNode[], structural: boolean) => void
}

function BlocksListEditor({
  blocks,
  basePointer,
  parentDepth,
  constraints,
  readOnly,
  errors,
  resolvedEntries,
  onOpenEntryPicker,
  onChangeBlocks,
}: BlocksListEditorProps) {
  const allowedBlocks = constraints.blocks ?? ["paragraph"]
  const maxDepth = constraints.max_depth ?? 8
  const canAddParagraph = allowedBlocks.includes("paragraph") && parentDepth + 1 <= maxDepth
  const canAddHeading = allowedBlocks.includes("heading") && parentDepth + 1 <= maxDepth
  // A list creates list (+1) -> list_item (+2) -> inner paragraph (+3)
  const canAddBulletList = allowedBlocks.includes("bullet_list") && parentDepth + 3 <= maxDepth
  const canAddOrderedList = allowedBlocks.includes("ordered_list") && parentDepth + 3 <= maxDepth

  function updateBlock(idx: number, nextBlock: RichTextBlockNode, structural: boolean) {
    const next = [...blocks]
    next[idx] = nextBlock
    onChangeBlocks(next, structural)
  }

  function removeBlock(idx: number) {
    const next = [...blocks]
    next.splice(idx, 1)
    onChangeBlocks(next, true)
  }

  function moveBlock(idx: number, delta: -1 | 1) {
    const target = idx + delta
    if (target < 0 || target >= blocks.length) return
    const next = [...blocks]
    const [item] = next.splice(idx, 1)
    next.splice(target, 0, item!)
    onChangeBlocks(next, true)
  }

  return <div className="rt-blocks">
    {blocks.map((block, idx) => {
      const blockPtr = `${basePointer}/${idx}`
      const blockDomId = pointerToDomId(blockPtr)
      const blockError = errors[blockPtr] || errors[`${blockPtr}/type`] || errors[`${blockPtr}/level`]

      return <div
        key={idx}
        id={blockDomId}
        tabIndex={-1}
        className={`rt-block-card${blockError ? " form-field-invalid" : ""}`}
      >
        <div className="rt-block-header">
          <div className="rt-block-kind">
            <span className="form-badge form-badge-kind">
              {block.type === "image" && "Image"}
              {block.type === "paragraph" && "Paragraph"}
              {block.type === "heading" && `Heading H${block.level}`}
              {block.type === "bullet_list" && "Bullet list"}
              {block.type === "ordered_list" && "Ordered list"}
            </span>
            {block.type === "heading" && (
              <select
                className="rt-level-select"
                value={block.level}
                disabled={readOnly}
                aria-label={`Heading ${idx + 1} level`}
                onChange={e => updateBlock(idx, { ...block, level: Number(e.target.value) }, true)}
              >
                {[1, 2, 3, 4, 5, 6].map(lvl => (
                  <option key={lvl} value={lvl}>H{lvl}</option>
                ))}
              </select>
            )}
          </div>
          {!readOnly && (
            <div className="rt-block-actions">
              <button
                type="button"
                className="composer-icon-btn"
                disabled={idx === 0}
                aria-label={`Move block ${idx + 1} up`}
                onClick={() => moveBlock(idx, -1)}
              >
                <ArrowUp aria-hidden="true" />
              </button>
              <button
                type="button"
                className="composer-icon-btn"
                disabled={idx === blocks.length - 1}
                aria-label={`Move block ${idx + 1} down`}
                onClick={() => moveBlock(idx, 1)}
              >
                <ArrowDown aria-hidden="true" />
              </button>
              <button
                type="button"
                className="composer-icon-btn composer-danger-icon-btn"
                aria-label={`Delete block ${idx + 1}`}
                onClick={() => removeBlock(idx)}
              >
                <Trash2 aria-hidden="true" />
              </button>
            </div>
          )}
        </div>

        {blockError && <p className="form-field-error" role="alert">{blockError}</p>}

        {block.type === "image" && (
          <AssetEditor value={block} constraints={{ allowed_mime_types: imageTypes }}
            onChange={readOnly ? undefined : (ref, structural) =>
              updateBlock(idx, { ...ref, type: "image" }, structural)} />
        )}

        {(block.type === "paragraph" || block.type === "heading") && (
          <InlineSegmentsEditor
            childrenNodes={block.children}
            blockPointer={blockPtr}
            constraints={constraints}
            readOnly={readOnly}
            errors={errors}
            resolvedEntries={resolvedEntries}
            onOpenEntryPicker={onOpenEntryPicker}
            onChangeChildren={(nextChildren, structural) =>
              updateBlock(idx, { ...block, children: nextChildren }, structural)}
          />
        )}

        {(block.type === "bullet_list" || block.type === "ordered_list") && (
          <div className="rt-list-items">
            {block.children.map((listItem, liIdx) => {
              const liPtr = `${blockPtr}/children/${liIdx}`
              const updateItem = (nextItem: RichTextListItemNode, structural: boolean) => {
                const nextItems = [...block.children]
                nextItems[liIdx] = nextItem
                updateBlock(idx, { ...block, children: nextItems }, structural)
              }
              return <div key={liIdx} className="rt-list-item">
                <div className="rt-list-item-head">
                  <span className="rt-list-item-label">
                    {block.type === "ordered_list" ? `${liIdx + 1}.` : "•"} Item {liIdx + 1}
                  </span>
                  {!readOnly && (
                    <div className="rt-block-actions">
                      <button
                        type="button"
                        className="composer-icon-btn"
                        disabled={liIdx === 0}
                        aria-label={`Move list item ${liIdx + 1} up`}
                        onClick={() => {
                          const nextItems = [...block.children]
                          const [moved] = nextItems.splice(liIdx, 1)
                          nextItems.splice(liIdx - 1, 0, moved!)
                          updateBlock(idx, { ...block, children: nextItems }, true)
                        }}
                      >
                        <ArrowUp aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="composer-icon-btn"
                        disabled={liIdx === block.children.length - 1}
                        aria-label={`Move list item ${liIdx + 1} down`}
                        onClick={() => {
                          const nextItems = [...block.children]
                          const [moved] = nextItems.splice(liIdx, 1)
                          nextItems.splice(liIdx + 1, 0, moved!)
                          updateBlock(idx, { ...block, children: nextItems }, true)
                        }}
                      >
                        <ArrowDown aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className="composer-icon-btn composer-danger-icon-btn"
                        disabled={block.children.length <= 1}
                        aria-label={`Delete list item ${liIdx + 1}`}
                        onClick={() => {
                          const nextItems = [...block.children]
                          nextItems.splice(liIdx, 1)
                          updateBlock(idx, { ...block, children: nextItems }, true)
                        }}
                      >
                        <Trash2 aria-hidden="true" />
                      </button>
                    </div>
                  )}
                </div>
                <BlocksListEditor
                  blocks={listItem.children}
                  basePointer={`${liPtr}/children`}
                  parentDepth={parentDepth + 2}
                  constraints={constraints}
                  readOnly={readOnly}
                  errors={errors}
                  resolvedEntries={resolvedEntries}
                  onOpenEntryPicker={onOpenEntryPicker}
                  onChangeBlocks={(nextInner, structural) =>
                    updateItem({ type: "list_item", children: nextInner }, structural)}
                />
              </div>
            })}
            {!readOnly && (
              <button
                type="button"
                className="entries-small-btn"
                onClick={() => updateBlock(idx, {
                  ...block,
                  children: [...block.children, { type: "list_item", children: [makeParagraphBlock("")] }],
                }, true)}
              >
                <Plus aria-hidden="true" /> Add list item
              </button>
            )}
          </div>
        )}
      </div>
    })}

    {!readOnly && (
      <div className="rt-add-block-bar">
        {allowedBlocks.includes("image") && parentDepth + 1 <= maxDepth && (
          <SelectMedia label="Add image" allowed={imageTypes}
            onPick={ref => onChangeBlocks([...blocks, { type: "image", ...ref }], true)} />
        )}
        {canAddParagraph && (
          <button
            type="button"
            className="entries-small-btn"
            onClick={() => onChangeBlocks([...blocks, makeParagraphBlock("")], true)}
          >
            <Pilcrow aria-hidden="true" /> Add paragraph
          </button>
        )}
        {canAddHeading && (
          <button
            type="button"
            className="entries-small-btn"
            onClick={() => onChangeBlocks([...blocks, makeHeadingBlock(2, "")], true)}
          >
            <Heading2 aria-hidden="true" /> Add heading
          </button>
        )}
        {canAddBulletList && (
          <button
            type="button"
            className="entries-small-btn"
            onClick={() => onChangeBlocks([...blocks, makeListBlock("bullet_list")], true)}
          >
            <List aria-hidden="true" /> Add bullet list
          </button>
        )}
        {canAddOrderedList && (
          <button
            type="button"
            className="entries-small-btn"
            onClick={() => onChangeBlocks([...blocks, makeListBlock("ordered_list")], true)}
          >
            <ListOrdered aria-hidden="true" /> Add ordered list
          </button>
        )}
      </div>
    )}
  </div>
}

export interface RichTextFieldEditorProps {
  field: PermittedField
  pointer: string
  present: boolean
  value: unknown
  readOnly: boolean
  errors: FieldErrorMap
  entries: EntriesClient
  entryCache: Map<string, EntrySummary | null>
  reusableTypeKeys: ReadonlySet<string>
  onChange: (
    update: { present: true, value: RichTextDocument } | { present: false },
    structural: boolean,
  ) => void
}

export function RichTextFieldEditor({
  field,
  pointer,
  present,
  value,
  readOnly,
  errors,
  entries,
  entryCache,
  reusableTypeKeys,
  onChange,
}: RichTextFieldEditorProps) {
  const constraints = getRichTextConstraints(field)
  const domId = pointerToDomId(pointer)
  const helpId = field.help ? `${domId}--help` : null
  const constraintText = describeFieldConstraints(field)
  const constraintId = constraintText ? `${domId}--constraints` : null
  const errorMessage = errors[pointer]
  const errorId = errorMessage ? `${domId}--error` : null
  const describedBy = [errorId, helpId, constraintId].filter((id): id is string => Boolean(id)).join(" ") || undefined

  const doc = present ? parseRichTextDocument(value) : null
  const charCount = countRichTextChars(doc)
  const maxChars = constraints.max_chars ?? 50000
  const overChars = charCount > maxChars

  const [entryPickerCallback, setEntryPickerCallback] = useState<((entry: EntrySummary) => void) | null>(null)
  useEffect(() => {
    if (readOnly) setEntryPickerCallback(null)
  }, [readOnly])

  const referencedIds = useMemo(() => {
    const ids: string[] = []
    if (doc) collectEntryLinkIds(doc.blocks, ids)
    return ids
  }, [doc])
  const resolvedEntries = useResolvedEntries(entries, referencedIds, entryCache)

  const hasSubError = Object.keys(errors).some(k => k === pointer || k.startsWith(`${pointer}/`))

  return <div
    id={domId}
    data-field-pointer={pointer}
    tabIndex={-1}
    className={`form-field rt-field${!field.editable ? " form-field-readonly" : ""}${hasSubError ? " form-field-invalid" : ""}`}
    aria-invalid={hasSubError ? "true" : undefined}
    aria-describedby={describedBy}
  >
    <div className="form-field-header">
      <span className="form-field-title">{field.label}</span>
      <span className="form-field-badges">
        <span className={`form-badge ${overChars ? "form-badge-required" : "form-badge-value"}`}>
          {charCount} / {maxChars} chars
        </span>
        {field.required && <span className="form-badge form-badge-required">Required</span>}
        {!field.editable && <span className="form-badge form-badge-readonly"><Lock aria-hidden="true" /> Read-only</span>}
      </span>
    </div>
    {field.help && <p id={helpId!} className="form-field-help">{field.help}</p>}
    {constraintText && <p id={constraintId!} className="form-field-constraints">{constraintText}</p>}
    {errorMessage && <p id={errorId!} className="form-field-error" role="alert">{errorMessage}</p>}

    {!doc ? (
      <div className="rt-empty-state">
        <p className="form-muted">Not set.</p>
        {!readOnly && (
          <button
            type="button"
            className="entries-small-btn"
            onClick={() => onChange({ present: true, value: createEmptyRichTextDocument(constraints) }, true)}
          >
            <Plus aria-hidden="true" /> Start rich text
          </button>
        )}
      </div>
    ) : (
      <>
        <div className="rt-preview-box" aria-label={`${field.label} preview`}>
          <div className="rt-preview-label">Structured preview (plain text safe)</div>
          <div className="rt-preview-content">
            {doc.blocks.length === 0 ? (
              <p className="form-muted">Empty rich text document.</p>
            ) : (
              renderPreviewBlocks(doc.blocks, domId)
            )}
          </div>
        </div>

        <BlocksListEditor
          blocks={doc.blocks}
          basePointer={`${pointer}/blocks`}
          parentDepth={0}
          constraints={constraints}
          readOnly={readOnly}
          errors={errors}
          resolvedEntries={resolvedEntries}
          onOpenEntryPicker={cb => setEntryPickerCallback(() => cb)}
          onChangeBlocks={(nextBlocks, structural) =>
            onChange({ present: true, value: { version: 1, blocks: nextBlocks } }, structural)}
        />

        {!readOnly && !field.required && (
          <div className="form-field-footer">
            <button
              type="button"
              className="form-inline-action"
              onClick={() => onChange({ present: false }, true)}
            >
              Unset rich text
            </button>
          </div>
        )}
      </>
    )}

    {entryPickerCallback && (
      <EntryRefPickerDialog
        title={`Link entry in ${field.label}`}
        entries={entries}
        reusableTypeKeys={reusableTypeKeys}
        allowedTypes={constraints.allowed_types ?? []}
        reusableOnly={false}
        onSelect={entry => {
          entryCache.set(entry.id, entry)
          const cb = entryPickerCallback
          setEntryPickerCallback(null)
          cb(entry)
        }}
        onCancel={() => setEntryPickerCallback(null)}
      />
    )}
  </div>
}
