import SwiftUI
#if os(macOS)
import AppKit
#elseif os(iOS)
import UIKit
#endif

public enum SkyUIFormatters {
    public static func shortModelName(_ model: String?) -> String {
        guard let model = model?.trimmingCharacters(in: .whitespacesAndNewlines), !model.isEmpty else {
            return "기본 모델"
        }
        if let slashIndex = model.lastIndex(of: "/") {
            let suffix = model[model.index(after: slashIndex)...]
            if !suffix.isEmpty {
                return String(suffix)
            }
        }
        return model
    }

    public static func tokenCount(_ count: Int) -> String {
        if count >= 1_000_000 {
            return String(format: "%.1fM", Double(count) / 1_000_000.0)
        }
        if count >= 1_000 {
            return String(format: "%.1fK", Double(count) / 1_000.0)
        }
        return "\(count)"
    }

    public static func chatTimestampDivider(fromMillis millis: Int64) -> String {
        let date = Date(timeIntervalSince1970: TimeInterval(millis) / 1000)
        let calendar = Calendar.current
        let timeFormatter = DateFormatter()
        timeFormatter.locale = Locale(identifier: "ko_KR")
        timeFormatter.dateFormat = "a h:mm"
        let timeString = timeFormatter.string(from: date)

        if calendar.isDateInToday(date) {
            return "오늘 \(timeString)"
        }
        if calendar.isDateInYesterday(date) {
            return "어제 \(timeString)"
        }
        let dateFormatter = DateFormatter()
        dateFormatter.locale = Locale(identifier: "ko_KR")
        if calendar.component(.year, from: date) == calendar.component(.year, from: Date()) {
            dateFormatter.dateFormat = "M월 d일 a h:mm"
        } else {
            dateFormatter.dateFormat = "yyyy년 M월 d일 a h:mm"
        }
        return dateFormatter.string(from: date)
    }

    public static func copyToClipboard(_ value: String) {
        #if os(macOS)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(value, forType: .string)
        #elseif os(iOS)
        UIPasteboard.general.string = value
        #endif
    }
}

public enum SkyMarkdownSegment: Identifiable, Equatable, Sendable {
    case text(id: Int, content: String)
    case code(id: Int, language: String, content: String)

    public var id: Int {
        switch self {
        case .text(let id, _), .code(let id, _, _):
            return id
        }
    }
}

public enum SkyMarkdownParser {
    public static func parse(_ source: String) -> [SkyMarkdownSegment] {
        var result: [SkyMarkdownSegment] = []
        let lines = source.components(separatedBy: "\n")
        var textBuffer: [String] = []
        var codeBuffer: [String] = []
        var inCodeBlock = false
        var codeLanguage = ""
        var nextId = 0

        for line in lines {
            if line.hasPrefix("```") {
                if inCodeBlock {
                    result.append(
                        .code(
                            id: nextId,
                            language: codeLanguage,
                            content: codeBuffer.joined(separator: "\n")
                        )
                    )
                    nextId += 1
                    codeBuffer = []
                    codeLanguage = ""
                    inCodeBlock = false
                } else {
                    let joinedText = textBuffer.joined(separator: "\n").trimmingCharacters(in: .newlines)
                    if !joinedText.isEmpty {
                        result.append(.text(id: nextId, content: joinedText))
                        nextId += 1
                    }
                    textBuffer = []
                    codeLanguage = String(line.dropFirst(3)).trimmingCharacters(in: .whitespaces)
                    inCodeBlock = true
                }
            } else if inCodeBlock {
                codeBuffer.append(line)
            } else {
                textBuffer.append(line)
            }
        }

        if inCodeBlock {
            result.append(
                .code(
                    id: nextId,
                    language: codeLanguage,
                    content: codeBuffer.joined(separator: "\n")
                )
            )
        } else {
            let joinedText = textBuffer.joined(separator: "\n").trimmingCharacters(in: .newlines)
            if !joinedText.isEmpty {
                result.append(.text(id: nextId, content: joinedText))
            }
        }

        return result
    }
}

public struct SkyMarkdownView: View {
    public let source: String
    public var copyText: String?

    public init(source: String, copyText: String? = nil) {
        self.source = source
        self.copyText = copyText
    }

    private var segments: [SkyMarkdownSegment] {
        SkyMarkdownParser.parse(source)
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(segments) { segment in
                switch segment {
                case .text(_, let content):
                    let textView = renderedInlineText(content)
                        .lineSpacing(3)
                        .foregroundStyle(SkyPalette.primaryInk)
                        .textSelection(.enabled)
                    if let copyText {
                        textView.contextMenu {
                            Button {
                                SkyUIFormatters.copyToClipboard(copyText)
                            } label: {
                                Label("복사", systemImage: "doc.on.doc")
                            }
                        }
                    } else {
                        textView
                    }
                case .code(_, let language, let content):
                    SkyMarkdownCodeBlockView(language: language, code: content)
                }
            }
        }
    }

    private func renderedInlineText(_ value: String) -> Text {
        if let attributed = try? AttributedString(
            markdown: value,
            options: AttributedString.MarkdownParsingOptions(
                interpretedSyntax: .inlineOnlyPreservingWhitespace
            )
        ) {
            return Text(attributed)
        }
        return Text(value)
    }
}

private struct SkyMarkdownCodeBlockView: View {
    let language: String
    let code: String
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(language.isEmpty ? "code" : language)
                    .font(.caption.monospaced().weight(.medium))
                    .foregroundStyle(SkyPalette.secondaryInk)
                Spacer()
                Button {
                    SkyUIFormatters.copyToClipboard(code)
                    copied = true
                    Task {
                        try? await Task.sleep(for: .seconds(1.4))
                        copied = false
                    }
                } label: {
                    Image(systemName: copied ? "checkmark" : "doc.on.doc")
                        .font(.caption.weight(.medium))
                        .foregroundStyle(copied ? SkyPalette.statusGreen : SkyPalette.secondaryInk)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)

            Rectangle()
                .fill(SkyPalette.hairline)
                .frame(height: 1)

            ScrollView(.horizontal, showsIndicators: false) {
                Text(code)
                    .font(.system(.footnote, design: .monospaced))
                    .foregroundStyle(SkyPalette.primaryInk)
                    .textSelection(.enabled)
                    .padding(10)
            }
        }
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(SkyPalette.codeBlockBackground)
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .strokeBorder(SkyPalette.cardBorder, lineWidth: 1)
        )
    }
}
