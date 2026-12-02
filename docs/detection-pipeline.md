# Detection Pipeline

English | [简体中文](zh-CN/detection-pipeline.md)

## Entry points and option precedence

`detect(buffer, options)` is the in-memory path. The supplied `Buffer` or `Uint8Array` is normalized to a `BufferSource`, so the whole supplied input is available to the detectors and `bytesExamined` equals its length.

`detectFile(filePath, options)` opens a regular file, runs the detection pipeline with a bounded range cache, and closes the handle before returning.

Options are merged in this order:

```text
call option > FileTypeParser constructor default > built-in default
```

The defaults are:

| Option | Default | Purpose |
| --- | ---: | --- |
| `headBytes` | 64 KiB | Maximum head sample. Common signatures need only the initial probe of up to 512 bytes. |
| `tailBytes` | 128 KiB | Limit for locating the ZIP end record and its optional comment. Footer signatures use targeted reads. |
| `maxReadBytes` | 2 MiB | Total file bytes that may be loaded. |
| text sniff limit | 64 KiB | Maximum head range considered by text rules. |
| ZIP directory limit | 2 MiB | Maximum central-directory bytes inspected. |

`useFileNameHint` and `includeSignals` default to `true`. A filename can be supplied explicitly for a buffer; `detectFile` derives the basename when the caller does not provide one.

## Preparing a file source

A file inspection starts with up to 512 bytes. A ZIP detector checks the final 22 bytes, expands the search for an archive comment when necessary, then requests the declared central directory and any stored package MIME marker.

`RangeSource` reads only the gaps in its cache. It can shorten a prefix or suffix sample to fit the remaining budget. A metadata structure must be available in full to support a structural match.

`bytesExamined` is the size of the union of the covered ranges. Overlapping head, tail, and directory ranges are counted once. It describes available inspection coverage, not the number of system calls and not the number of bytes copied into a detector.

## Detector order

```mermaid
flowchart TD
  START[Input source] --> EMPTY{Empty?}
  EMPTY -- yes --> UNKNOWN_EMPTY[unknown + empty-input]
  EMPTY -- no --> SIGNATURE[Binary signature detector]
  SIGNATURE --> HIT{Signature match?}
  HIT -- yes --> CONTAINER{ZIP / OLE / RIFF?}
  CONTAINER -- yes --> REFINE[Safe container refinement]
  CONTAINER -- no --> RESULT[Build public result]
  REFINE --> RESULT
  HIT -- no --> TEXT[Text detector]
  TEXT --> TEXT_HIT{Text rule match?}
  TEXT_HIT -- yes --> RESULT
  TEXT_HIT -- no --> UNKNOWN[unknown]
  UNKNOWN --> RESULT
```

The signature detector runs first. It checks fixed markers and small structured headers for images, audio/video, archives, executables, databases, documents, and other binary formats. A signature candidate is sent to container refinement when it is a generic ZIP, OLE, or RIFF container.

The text detector runs only when no binary signature matches. It checks BOMs, BOM-less UTF-16 zero-byte patterns, UTF-8 validity, printable content, shebangs, XML/HTML/SVG structure, JSON parsing, RFC 5322 headers, CSV row consistency, and INI sections. A recognized text format can be authoritative when its structure is strong. Plain text and filename-derived text formats remain lower-confidence results.

## Content evidence and refinement

Container refinement reads metadata only:

- ZIP central-directory names identify DOCX, XLSX, PPTX, EPUB, JAR, APK, IPA, VSIX, and OpenDocument packages. EPUB requires its stored MIME value and container descriptor. OpenDocument subtypes use the stored MIME value.
- OLE refinement follows FAT and directory sectors and matches the names of streams directly under the root. Nested document streams and ordinary payload text do not identify the enclosing file.
- RIFF subtypes distinguish WAVE, AVI, and WEBP. An unrecognized RIFF subtype remains the generic `riff` type.

ZIP refinement can inspect a stored EPUB or OpenDocument MIME marker up to 4096 bytes.

## Diagnostics and partial data

Diagnostics explain why a result may be incomplete:

| Code | Meaning |
| --- | --- |
| `empty-input` | The input has zero bytes. |
| `read-budget-exceeded` | The file budget prevented one or more requested ranges from loading. |
| `insufficient-data` | The available bytes were insufficient for identification or only a prefix of a possible JSON document was sampled. |
| `container-refinement-skipped` | Container metadata was unavailable, incomplete, malformed, or outside a safe limit. |

The public diagnostic union also reserves `truncated-signature` for a signature rule that sees an incomplete structure and `ambiguous-result` for a rule that cannot distinguish compatible interpretations. The current built-in rules generally return no candidate or a lower-confidence candidate for those situations.

Recognition rules are written to return `null` or a lower-confidence candidate when bytes are missing. Truncated or malformed input should therefore produce a result with diagnostics rather than an uncaught parser exception. File opening and invalid option failures are different: they use `FileTypeError` with an error code such as `read-failed`, `permission-denied`, `invalid-input`, or `invalid-options`.

## Testing the pipeline

Pipeline tests should cover both source kinds and the evidence boundary:

1. Run a real fixture through `detect` with an unrelated filename to prove content recognition.
2. Run the same fixture through `detectFile` to exercise bounded windows and diagnostics.
3. Test renamed binary content to ensure the filename cannot override a signature.
4. Test text samples with and without BOMs, including UTF-16 patterns and structured formats.
5. Test truncated signatures, constrained read budgets, and malformed container directories.
6. Assert the public result fields, signals, confidence/authority expectations, and relevant diagnostics.

The repository's `npm run check` command builds TypeScript and runs the Node test suite. `npm run pack:check` additionally validates the published allowlist and packed metadata.
