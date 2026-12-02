# 检测流程

[English](../detection-pipeline.md) | 简体中文

## 入口与选项优先级

`detect(buffer, options)` 是内存路径。传入的 `Buffer` 或 `Uint8Array` 会规范化为 `BufferSource`，因此整个输入都可供检测器使用，`bytesExamined` 等于输入长度。

`detectFile(filePath, options)` 打开普通文件，通过有预算的区间缓存运行检测流程，并在返回前关闭文件句柄。

选项按以下顺序合并：

```text
调用参数 > FileTypeParser 构造函数默认值 > 内置默认值
```

内置默认值如下：

| 选项 | 默认值 | 作用 |
| --- | ---: | --- |
| `headBytes` | 64 KiB | 头部采样上限。常见签名最多只需首次读取的 512 字节。 |
| `tailBytes` | 128 KiB | ZIP 结束记录及归档注释的搜索窗口上限。固定位置的尾部签名使用定位读取。 |
| `maxReadBytes` | 2 MiB | 文件最多载入的总字节数。 |
| 文本探测上限 | 64 KiB | 文本规则最多检查的头部范围。 |
| ZIP 目录上限 | 2 MiB | 最多检查的中央目录字节数。 |

`useFileNameHint` 和 `includeSignals` 默认都是 `true`。对 Buffer 输入可以显式提供文件名；对文件输入，如果调用方没有提供，`detectFile` 会使用路径的 basename。

## 准备文件 source

文件首先读取最多 512 字节。对于 ZIP，解析器检查最后 22 字节，必要时扩大尾窗以覆盖归档注释，再请求中央目录和包内存储的 MIME 标识。

`RangeSource` 只读取缓存中缺少的区间。剩余预算不足时，头尾采样窗口可以缩短；目录等结构化元数据需要完整读取才能作为识别依据。

`bytesExamined` 是所有已覆盖范围的并集大小。头部、尾部和目录范围重叠时只计算一次。它描述可供检查的覆盖量，不代表系统调用次数，也不代表检测器内部复制的字节数。

## 检测器顺序

```mermaid
flowchart TD
  START[输入 source] --> EMPTY{是否为空？}
  EMPTY -- 是 --> UNKNOWN_EMPTY[unknown + empty-input]
  EMPTY -- 否 --> SIGNATURE[二进制签名检测器]
  SIGNATURE --> HIT{命中签名？}
  HIT -- 是 --> CONTAINER{ZIP / OLE / RIFF？}
  CONTAINER -- 是 --> REFINE[安全的容器细化]
  CONTAINER -- 否 --> RESULT[构造公开结果]
  REFINE --> RESULT
  HIT -- 否 --> TEXT[文本检测器]
  TEXT --> TEXT_HIT{命中文本规则？}
  TEXT_HIT -- 是 --> RESULT
  TEXT_HIT -- 否 --> UNKNOWN[unknown]
  UNKNOWN --> RESULT
```

流程先运行签名检测器。它用固定魔数和小型结构头识别图片、音视频、归档、可执行文件、数据库、文档等二进制格式。若命中的是通用 ZIP、OLE 或 RIFF 容器，则进入容器细化。

只有没有二进制签名命中时才运行文本检测器。它依次检查 BOM、无 BOM 的 UTF-16 零字节模式、UTF-8 有效性、可打印内容、shebang、XML/HTML/SVG 结构、JSON 解析、RFC 5322 头、CSV 行一致性和 INI 段落。结构证据很强的文本格式可以标记为权威识别；普通文本和由文件名推导出的文本格式保持较低置信度。

## 内容证据与容器细化

容器细化只读取元数据：

- ZIP 中央目录的条目名可识别 DOCX、XLSX、PPTX、EPUB、JAR、APK、IPA、VSIX 和 OpenDocument 包。EPUB 需要已存储的 MIME 标识和容器描述文件；OpenDocument 依据 MIME 标识区分子类型。
- OLE 细化沿 FAT 和目录链读取根存储的直接子流，按流名精确区分文档类型。嵌入文档和正文里的同名字符串不会触发匹配。
- RIFF 子类型可区分 WAVE、AVI 和 WEBP。未识别的 RIFF 子类型保留为通用 `riff`。

ZIP 细化可以读取以存储方式写入的 EPUB 或 OpenDocument MIME 标识，大小上限为 4096 字节。

## 诊断与部分数据

诊断用于解释结果为什么可能不完整：

| 代码 | 含义 |
| --- | --- |
| `empty-input` | 输入长度为零。 |
| `read-budget-exceeded` | 文件读取预算阻止了一个或多个范围载入。 |
| `insufficient-data` | 采样不足以识别文件，或只采到了疑似 JSON 文档的前缀。 |
| `container-refinement-skipped` | 容器元数据不可用、不完整、格式错误或超出安全上限。 |

公开诊断联合类型还为 `truncated-signature`（签名规则发现结构不完整）和 `ambiguous-result`（规则无法区分兼容解释）保留了代码。当前内置规则遇到这些情况时通常返回空 candidate 或降低置信度。

规则在数据缺失时应返回 `null` 或较低置信度的 candidate。因此截断或格式错误的输入应返回带诊断的结果，而不是抛出未捕获的解析异常。文件打开失败和选项非法属于另一类错误，会通过 `FileTypeError` 返回 `read-failed`、`permission-denied`、`invalid-input` 或 `invalid-options` 等错误码。

## 流程测试

流程测试应覆盖两类 source 和证据边界：

1. 使用无关文件名把真实样本传给 `detect`，证明识别依赖内容。
2. 把同一样本传给 `detectFile`，覆盖有界窗口和诊断。
3. 测试改名后的二进制内容，确保文件名不能覆盖签名。
4. 测试有 BOM、无 BOM 的文本，包括 UTF-16 模式和结构化文本。
5. 测试截断签名、受限读取预算和错误的容器目录。
6. 断言公开结果字段、signals、置信度/权威性以及相关诊断。

仓库的 `npm run check` 会编译 TypeScript 并运行 Node 测试套件；`npm run pack:check` 还会校验发布白名单和打包元数据。
