import { AssetEditor } from "./asset-picker"
import type { AssetRef } from "./media-api"
import { Lock, PackageCheck } from "lucide-react"
import type { PathSegment } from "./composer-state"
import { CompositionFieldEditor, useComposerContext } from "./composition-editor"
import { EntryRefFieldEditor } from "./entry-ref-picker"
import {
  describeFieldConstraints,
  getEnumConstraints,
  getIntegerConstraints,
  getRecordFields,
  getTextConstraints,
  getValueAtKeys,
  isSupportedFieldKind,
  joinPointer,
  joinRawIntegerKey,
  pointerToDomId,
  type DraftContentState,
} from "./form-state"
import { RichTextFieldEditor } from "./rich-text-editor"
import type { PermittedField } from "./schemas-api"

export interface FieldErrorMap {
  [pointer: string]: string
}

interface SchemaFieldsRendererProps {
  fields: PermittedField[]
  draft: DraftContentState
  errors: FieldErrorMap
  formDisabled: boolean
  basePath?: string
  keyPath?: PathSegment[]
  rawIntegerBase?: string
  depth?: number
  onChangeValue: (
    keyPath: PathSegment[],
    pointer: string,
    update: { present: true, value: unknown } | { present: false },
    options?: { structural?: boolean },
  ) => void
  onChangeInteger: (keyPath: PathSegment[], pointer: string, rawKey: string, raw: string) => void
}

function formatPreservedJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function buildDescribedBy(ids: (string | null | undefined)[]): string | undefined {
  const filtered = ids.filter((id): id is string => Boolean(id))
  return filtered.length > 0 ? filtered.join(" ") : undefined
}

export function SchemaFieldsRenderer({
  fields,
  draft,
  errors,
  formDisabled,
  basePath = "/content",
  keyPath = [],
  rawIntegerBase = "/content",
  depth = 0,
  onChangeValue,
  onChangeInteger,
}: SchemaFieldsRendererProps) {
  const composer = useComposerContext()

  return <>
    {fields.map(field => {
      const pointer = joinPointer(basePath, field.key)
      const childKeys: PathSegment[] = [...keyPath, field.key]
      const rawKey = joinRawIntegerKey(rawIntegerBase, field.key)
      const domId = pointerToDomId(pointer)
      const helpId = field.help ? `${domId}--help` : null
      const constraintText = describeFieldConstraints(field)
      const constraintId = constraintText ? `${domId}--constraints` : null
      const errorMessage = errors[pointer]
      const errorId = errorMessage ? `${domId}--error` : null
      const describedBy = buildDescribedBy([errorId, helpId, constraintId])
      const readOnly = formDisabled || !field.editable
      const { present, value } = getValueAtKeys(draft.values, childKeys)

      // Nested record fieldset
      if (field.kind === "record") {
        const subFields = getRecordFields(field)
        return <fieldset
          key={pointer}
          id={domId}
          tabIndex={-1}
          className={`form-record${!field.editable ? " form-field-readonly" : ""}${errorMessage ? " form-field-invalid" : ""}`}
          aria-invalid={errorMessage ? "true" : undefined}
          aria-describedby={describedBy}
        >
          <legend className="form-record-legend">
            <span>{field.label}</span>
            {field.required && <span className="form-badge form-badge-required">Required</span>}
            {!field.editable && <span className="form-badge form-badge-readonly"><Lock aria-hidden="true" /> Read-only</span>}
          </legend>
          {field.help && <p id={helpId!} className="form-field-help">{field.help}</p>}
          {constraintText && <p id={constraintId!} className="form-field-constraints">{constraintText}</p>}
          {errorMessage && <p id={errorId!} className="form-field-error" role="alert">{errorMessage}</p>}
          <div className="form-record-body">
            {subFields.length === 0 ? (
              <p className="form-muted">No visible fields in this record.</p>
            ) : (
              <SchemaFieldsRenderer
                fields={subFields}
                draft={draft}
                errors={errors}
                formDisabled={readOnly}
                basePath={pointer}
                keyPath={childKeys}
                rawIntegerBase={rawKey}
                depth={depth + 1}
                onChangeValue={onChangeValue}
                onChangeInteger={onChangeInteger}
              />
            )}
          </div>
        </fieldset>
      }

      // Visual Composition composer
      if (field.kind === "composition") {
        return <CompositionFieldEditor
          key={pointer}
          field={field}
          pointer={pointer}
          keyPath={childKeys}
          depth={depth}
          value={value}
          readOnly={readOnly}
          errors={errors}
          onChangeValue={onChangeValue}
          onChangeInteger={onChangeInteger}
        />
      }

      if (field.kind === "asset") {
        const ref = typeof value === "string" ? { asset_id: value } : value as AssetRef | undefined
        return <div key={pointer} id={domId} data-field-pointer={pointer} tabIndex={-1}
          role="group" aria-label={field.label} aria-invalid={!!errorMessage} aria-describedby={describedBy}
          className={`form-field${errorMessage ? " form-field-invalid" : ""}`}>
          <div className="form-field-header">
            <span className="form-field-title">{field.label}</span>
            {field.required && <span className="form-badge form-badge-required">Required</span>}
            {!field.editable && <span className="form-badge form-badge-readonly">Read-only</span>}
          </div>
          {field.help && <p id={helpId!} className="form-field-help">{field.help}</p>}
          {errorMessage && <p id={errorId!} role="alert" className="form-field-error">{errorMessage}</p>}
          <AssetEditor value={ref} constraints={field.constraints}
            onChange={readOnly ? undefined : (next, structural) =>
              onChangeValue(childKeys, pointer, { present: true, value: next }, { structural })}
            onRemove={readOnly || field.required ? undefined : () =>
              onChangeValue(childKeys, pointer, { present: false }, { structural: true })} />
        </div>
      }

      // Structured JSON Rich Text editor
      if (field.kind === "rich_text") {
        return <RichTextFieldEditor
          key={pointer}
          field={field}
          pointer={pointer}
          present={present}
          value={value}
          readOnly={readOnly}
          errors={errors}
          entries={composer.entries}
          entryCache={composer.entryCache}
          reusableTypeKeys={composer.reusableTypeKeys}
          onChange={(update, structural) =>
            onChangeValue(childKeys, pointer, update, { structural })}
        />
      }

      // Space-scoped Entry reference picker (single and bounded list)
      if (field.kind === "entry_ref") {
        return <EntryRefFieldEditor
          key={pointer}
          field={field}
          pointer={pointer}
          present={present}
          value={value}
          readOnly={readOnly}
          errors={errors}
          entries={composer.entries}
          entryCache={composer.entryCache}
          reusableTypeKeys={composer.reusableTypeKeys}
          onChange={update => onChangeValue(childKeys, pointer, update, { structural: true })}
        />
      }

      // Unsupported or future field kinds (unknown kinds)
      if (!isSupportedFieldKind(field.kind)) {
        return <div
          key={pointer}
          id={domId}
          tabIndex={-1}
          className={`form-field form-field-unsupported${!field.editable ? " form-field-readonly" : ""}${errorMessage ? " form-field-invalid" : ""}`}
          aria-invalid={errorMessage ? "true" : undefined}
          aria-describedby={describedBy}
        >
          <div className="form-field-header">
            <span className="form-field-title">{field.label}</span>
            <span className="form-field-badges">
              <span className="form-badge form-badge-kind">{field.kind}</span>
              {field.required && <span className="form-badge form-badge-required">Required</span>}
              {!field.editable ? (
                <span className="form-badge form-badge-readonly"><Lock aria-hidden="true" /> Read-only</span>
              ) : (
                <span className="form-badge form-badge-preserved"><PackageCheck aria-hidden="true" /> Preserved on save</span>
              )}
            </span>
          </div>
          {field.help && <p id={helpId!} className="form-field-help">{field.help}</p>}
          {constraintText && <p id={constraintId!} className="form-field-constraints">{constraintText}</p>}
          {errorMessage && <p id={errorId!} className="form-field-error" role="alert">{errorMessage}</p>}
          {present ? (
            <div className="form-preserved-box">
              <p className="form-preserved-note">
                {field.editable
                  ? `Existing ${field.kind} data is preserved untouched when you save this draft.`
                  : `Read-only ${field.kind} data is preserved on the server.`}
              </p>
              <pre className="form-preserved-json">{formatPreservedJson(value)}</pre>
            </div>
          ) : (
            <p className="form-preserved-empty">
              Not set. Editing <code>{field.kind}</code> fields is not available in this form.
            </p>
          )}
        </div>
      }

      // Text field (plain, slug, url)
      if (field.kind === "text") {
        const c = getTextConstraints(field)
        const isMultiline = c.format === "plain" && (c.max_length ?? 0) >= 250
        const strVal = typeof value === "string" ? value : ""
        const isExplicitEmpty = present && strVal === ""
        const canExplicitUnset = !field.required && !readOnly && isExplicitEmpty

        return <div
          key={pointer}
          className={`form-field${!field.editable ? " form-field-readonly" : ""}${errorMessage ? " form-field-invalid" : ""}`}
        >
          <div className="form-field-header">
            <label htmlFor={domId}>{field.label}</label>
            <span className="form-field-badges">
              {field.required && <span className="form-badge form-badge-required">Required</span>}
              {!field.editable && <span className="form-badge form-badge-readonly"><Lock aria-hidden="true" /> Read-only</span>}
              {isExplicitEmpty && <span className="form-badge form-badge-empty">Empty string (&quot;&quot;)</span>}
            </span>
          </div>
          {field.help && <p id={helpId!} className="form-field-help">{field.help}</p>}
          {isMultiline ? (
            <textarea
              id={domId}
              rows={4}
              value={strVal}
              placeholder={present ? undefined : "Not set"}
              disabled={readOnly}
              aria-required={field.required ? "true" : undefined}
              aria-invalid={errorMessage ? "true" : undefined}
              aria-describedby={describedBy}
              onChange={e => {
                const next = e.target.value
                if (!field.required && next === "") {
                  onChangeValue(childKeys, pointer, { present: false })
                } else {
                  onChangeValue(childKeys, pointer, { present: true, value: next })
                }
              }}
            />
          ) : (
            <input
              id={domId}
              type={c.format === "url" ? "url" : "text"}
              value={strVal}
              placeholder={present ? undefined : (c.format === "url" ? "https://example.org" : "Not set")}
              disabled={readOnly}
              aria-required={field.required ? "true" : undefined}
              aria-invalid={errorMessage ? "true" : undefined}
              aria-describedby={describedBy}
              onChange={e => {
                const next = e.target.value
                if (!field.required && next === "") {
                  onChangeValue(childKeys, pointer, { present: false })
                } else {
                  onChangeValue(childKeys, pointer, { present: true, value: next })
                }
              }}
            />
          )}
          <div className="form-field-footer">
            {constraintText && <p id={constraintId!} className="form-field-constraints">{constraintText}</p>}
            {canExplicitUnset && (
              <button
                type="button"
                className="form-inline-action"
                onClick={() => onChangeValue(childKeys, pointer, { present: false }, { structural: true })}
              >
                Unset
              </button>
            )}
          </div>
          {errorMessage && <p id={errorId!} className="form-field-error" role="alert">{errorMessage}</p>}
        </div>
      }

      // Integer field
      if (field.kind === "integer") {
        const c = getIntegerConstraints(field)
        const rawVal = Object.prototype.hasOwnProperty.call(draft.rawIntegers, rawKey)
          ? draft.rawIntegers[rawKey]!
          : (typeof value === "number" || typeof value === "string" ? String(value) : "")

        return <div
          key={pointer}
          className={`form-field${!field.editable ? " form-field-readonly" : ""}${errorMessage ? " form-field-invalid" : ""}`}
        >
          <div className="form-field-header">
            <label htmlFor={domId}>{field.label}</label>
            <span className="form-field-badges">
              {field.required && <span className="form-badge form-badge-required">Required</span>}
              {!field.editable && <span className="form-badge form-badge-readonly"><Lock aria-hidden="true" /> Read-only</span>}
            </span>
          </div>
          {field.help && <p id={helpId!} className="form-field-help">{field.help}</p>}
          <input
            id={domId}
            type="number"
            step="1"
            min={c.min}
            max={c.max}
            value={rawVal}
            placeholder="Not set"
            disabled={readOnly}
            aria-required={field.required ? "true" : undefined}
            aria-invalid={errorMessage ? "true" : undefined}
            aria-describedby={describedBy}
            onChange={e => onChangeInteger(childKeys, pointer, rawKey, e.target.value)}
          />
          {constraintText && <p id={constraintId!} className="form-field-constraints">{constraintText}</p>}
          {errorMessage && <p id={errorId!} className="form-field-error" role="alert">{errorMessage}</p>}
        </div>
      }

      // Boolean field: required uses checkbox (explicit false vs true); optional uses 3-state select (unset vs false vs true)
      if (field.kind === "boolean") {
        if (field.required) {
          const checked = value === true
          return <div
            key={pointer}
            className={`form-field${!field.editable ? " form-field-readonly" : ""}${errorMessage ? " form-field-invalid" : ""}`}
          >
            <div className="form-field-header">
              <label htmlFor={domId} className="form-checkbox-label">
                <input
                  id={domId}
                  type="checkbox"
                  checked={checked}
                  disabled={readOnly}
                  aria-required="true"
                  aria-invalid={errorMessage ? "true" : undefined}
                  aria-describedby={describedBy}
                  onChange={e => onChangeValue(childKeys, pointer, { present: true, value: e.target.checked }, { structural: true })}
                />
                <span>{field.label}</span>
              </label>
              <span className="form-field-badges">
                <span className="form-badge form-badge-value">{checked ? "true" : "false"}</span>
                <span className="form-badge form-badge-required">Required</span>
                {!field.editable && <span className="form-badge form-badge-readonly"><Lock aria-hidden="true" /> Read-only</span>}
              </span>
            </div>
            {field.help && <p id={helpId!} className="form-field-help">{field.help}</p>}
            {constraintText && <p id={constraintId!} className="form-field-constraints">{constraintText}</p>}
            {errorMessage && <p id={errorId!} className="form-field-error" role="alert">{errorMessage}</p>}
          </div>
        }

        const triState = !present ? "" : value === true ? "true" : value === false ? "false" : ""
        return <div
          key={pointer}
          className={`form-field${!field.editable ? " form-field-readonly" : ""}${errorMessage ? " form-field-invalid" : ""}`}
        >
          <div className="form-field-header">
            <label htmlFor={domId}>{field.label}</label>
            <span className="form-field-badges">
              {!field.editable && <span className="form-badge form-badge-readonly"><Lock aria-hidden="true" /> Read-only</span>}
            </span>
          </div>
          {field.help && <p id={helpId!} className="form-field-help">{field.help}</p>}
          <select
            id={domId}
            value={triState}
            disabled={readOnly}
            aria-invalid={errorMessage ? "true" : undefined}
            aria-describedby={describedBy}
            onChange={e => {
              const v = e.target.value
              if (v === "true") onChangeValue(childKeys, pointer, { present: true, value: true }, { structural: true })
              else if (v === "false") onChangeValue(childKeys, pointer, { present: true, value: false }, { structural: true })
              else onChangeValue(childKeys, pointer, { present: false }, { structural: true })
            }}
          >
            <option value="">Not set</option>
            <option value="false">False</option>
            <option value="true">True</option>
          </select>
          {constraintText && <p id={constraintId!} className="form-field-constraints">{constraintText}</p>}
          {errorMessage && <p id={errorId!} className="form-field-error" role="alert">{errorMessage}</p>}
        </div>
      }

      // Enum field
      const enumConstraints = getEnumConstraints(field)
      const options = enumConstraints.values ?? []
      const selectedVal = present && typeof value === "string" ? value : ""
      const showBlankOption = !field.required || selectedVal === "" || !options.includes(selectedVal)

      return <div
        key={pointer}
        className={`form-field${!field.editable ? " form-field-readonly" : ""}${errorMessage ? " form-field-invalid" : ""}`}
      >
        <div className="form-field-header">
          <label htmlFor={domId}>{field.label}</label>
          <span className="form-field-badges">
            {field.required && <span className="form-badge form-badge-required">Required</span>}
            {!field.editable && <span className="form-badge form-badge-readonly"><Lock aria-hidden="true" /> Read-only</span>}
          </span>
        </div>
        {field.help && <p id={helpId!} className="form-field-help">{field.help}</p>}
        <select
          id={domId}
          value={selectedVal}
          disabled={readOnly}
          aria-required={field.required ? "true" : undefined}
          aria-invalid={errorMessage ? "true" : undefined}
          aria-describedby={describedBy}
          onChange={e => {
            const v = e.target.value
            if (v === "") onChangeValue(childKeys, pointer, { present: false }, { structural: true })
            else onChangeValue(childKeys, pointer, { present: true, value: v }, { structural: true })
          }}
        >
          {showBlankOption && (
            <option value="">{field.required ? "Select an option…" : "Not set"}</option>
          )}
          {options.map(opt => (
            <option key={opt} value={opt}>{opt}</option>
          ))}
        </select>
        {constraintText && <p id={constraintId!} className="form-field-constraints">{constraintText}</p>}
        {errorMessage && <p id={errorId!} className="form-field-error" role="alert">{errorMessage}</p>}
      </div>
    })}
  </>
}
