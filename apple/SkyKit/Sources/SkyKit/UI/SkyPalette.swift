import SwiftUI
#if os(macOS)
import AppKit
#elseif os(iOS)
import UIKit
#endif

public enum SkyPalette {
    public static let sidebarBackground = adaptive(
        light: (0.968, 0.968, 0.968, 1.0),
        dark: (0.095, 0.095, 0.105, 1.0)
    )
    public static let canvasBackground = adaptive(
        light: (1.0, 1.0, 1.0, 1.0),
        dark: (0.072, 0.072, 0.080, 1.0)
    )
    public static let settingsCanvasBackground = adaptive(
        light: (0.964, 0.964, 0.964, 1.0),
        dark: (0.082, 0.082, 0.092, 1.0)
    )
    public static let cardBackground = adaptive(
        light: (1.0, 1.0, 1.0, 1.0),
        dark: (0.122, 0.122, 0.136, 1.0)
    )
    public static let composerBackground = adaptive(
        light: (1.0, 1.0, 1.0, 1.0),
        dark: (0.115, 0.115, 0.128, 1.0)
    )
    public static let assistantBubble = adaptive(
        light: (0.949, 0.949, 0.949, 1.0),
        dark: (0.138, 0.138, 0.152, 1.0)
    )
    public static let codeBlockBackground = adaptive(
        light: (0.972, 0.972, 0.972, 1.0),
        dark: (0.098, 0.098, 0.110, 1.0)
    )
    public static let userBubble = adaptive(
        light: (0.115, 0.115, 0.128, 1.0),
        dark: (0.918, 0.918, 0.935, 1.0)
    )
    public static let userBubbleForeground = adaptive(
        light: (1.0, 1.0, 1.0, 1.0),
        dark: (0.085, 0.085, 0.095, 1.0)
    )
    public static let primaryInk = adaptive(
        light: (0.098, 0.098, 0.110, 1.0),
        dark: (0.955, 0.955, 0.968, 1.0)
    )
    public static let secondaryInk = adaptive(
        light: (0.435, 0.435, 0.465, 1.0),
        dark: (0.620, 0.620, 0.655, 1.0)
    )
    #if os(macOS)
    public static let tertiaryInkNSColor = adaptiveNSColor(
        light: NSColor(calibratedRed: 0.595, green: 0.595, blue: 0.625, alpha: 1.0),
        dark: NSColor(calibratedRed: 0.465, green: 0.465, blue: 0.500, alpha: 1.0)
    )
    public static let tertiaryInk = Color(nsColor: tertiaryInkNSColor)
    #else
    public static let tertiaryInk = adaptive(
        light: (0.595, 0.595, 0.625, 1.0),
        dark: (0.465, 0.465, 0.500, 1.0)
    )
    #endif
    public static let hairline = adaptive(
        light: (0.0, 0.0, 0.0, 0.075),
        dark: (1.0, 1.0, 1.0, 0.085)
    )
    public static let cardBorder = adaptive(
        light: (0.0, 0.0, 0.0, 0.065),
        dark: (1.0, 1.0, 1.0, 0.080)
    )
    public static let composerBorder = adaptive(
        light: (0.0, 0.0, 0.0, 0.105),
        dark: (1.0, 1.0, 1.0, 0.120)
    )
    public static let sidebarSelection = adaptive(
        light: (0.0, 0.0, 0.0, 0.065),
        dark: (1.0, 1.0, 1.0, 0.090)
    )
    public static let sidebarHover = adaptive(
        light: (0.0, 0.0, 0.0, 0.038),
        dark: (1.0, 1.0, 1.0, 0.050)
    )
    public static let subtleFill = adaptive(
        light: (0.0, 0.0, 0.0, 0.048),
        dark: (1.0, 1.0, 1.0, 0.070)
    )
    public static let floatingControlFill = adaptive(
        light: (0.955, 0.955, 0.955, 0.92),
        dark: (0.155, 0.155, 0.172, 0.92)
    )
    public static let primaryButtonFill = adaptive(
        light: (0.110, 0.110, 0.125, 1.0),
        dark: (0.945, 0.945, 0.960, 1.0)
    )
    public static let primaryButtonForeground = adaptive(
        light: (1.0, 1.0, 1.0, 1.0),
        dark: (0.085, 0.085, 0.095, 1.0)
    )
    public static let neutralSwipeAction = Color(red: 0.36, green: 0.36, blue: 0.40)
    public static let statusGreen = Color(red: 0.19, green: 0.72, blue: 0.42)
    public static let statusAmber = Color(red: 0.92, green: 0.62, blue: 0.14)
    public static let statusRed = Color(red: 0.88, green: 0.28, blue: 0.28)

    private typealias RGBA = (red: CGFloat, green: CGFloat, blue: CGFloat, alpha: CGFloat)

    #if os(macOS)
    private static func adaptiveNSColor(light: NSColor, dark: NSColor) -> NSColor {
        NSColor(name: nil) { appearance in
            switch appearance.bestMatch(from: [.darkAqua, .aqua]) {
            case .darkAqua:
                return dark
            default:
                return light
            }
        }
    }

    private static func adaptive(light: RGBA, dark: RGBA) -> Color {
        Color(
            nsColor: adaptiveNSColor(
                light: NSColor(calibratedRed: light.red, green: light.green, blue: light.blue, alpha: light.alpha),
                dark: NSColor(calibratedRed: dark.red, green: dark.green, blue: dark.blue, alpha: dark.alpha)
            )
        )
    }
    #elseif os(iOS)
    private static func adaptive(light: RGBA, dark: RGBA) -> Color {
        Color(
            uiColor: UIColor { traits in
                let rgba = traits.userInterfaceStyle == .dark ? dark : light
                return UIColor(red: rgba.red, green: rgba.green, blue: rgba.blue, alpha: rgba.alpha)
            }
        )
    }
    #else
    private static func adaptive(light: RGBA, dark: RGBA) -> Color {
        Color(red: light.red, green: light.green, blue: light.blue, opacity: light.alpha)
    }
    #endif
}

public struct SkyProminentButtonStyle: ButtonStyle {
    @Environment(\.isEnabled) private var isEnabled

    public init() {}

    public func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(SkyPalette.primaryButtonForeground)
            .padding(.horizontal, 16)
            .padding(.vertical, 9)
            .background(
                Capsule(style: .continuous)
                    .fill(SkyPalette.primaryButtonFill.opacity(configuration.isPressed ? 0.78 : 1.0))
            )
            .opacity(isEnabled ? 1.0 : 0.38)
    }
}
