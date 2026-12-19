import CoreImage
import CoreImage.CIFilterBuiltins
import SwiftUI
#if os(macOS)
import AppKit
#elseif os(iOS)
import UIKit
#endif

public struct QRCodeView: View {
    public let payload: String
    public let size: CGFloat

    private let context = CIContext()

    public init(payload: String, size: CGFloat = 200) {
        self.payload = payload
        self.size = size
    }

    public var body: some View {
        Group {
            if let cgImage = makeQRCodeCGImage(from: payload) {
                platformImage(from: cgImage)
                    .interpolation(.none)
                    .resizable()
                    .scaledToFit()
            } else {
                Image(systemName: "qrcode")
                    .resizable()
                    .scaledToFit()
                    .foregroundStyle(.secondary)
            }
        }
        .frame(width: size, height: size)
    }

    private func makeQRCodeCGImage(from text: String) -> CGImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        filter.correctionLevel = "M"
        guard let outputImage = filter.outputImage else {
            return nil
        }
        return context.createCGImage(outputImage, from: outputImage.extent)
    }

    private func platformImage(from cgImage: CGImage) -> Image {
        #if os(macOS)
        return Image(nsImage: NSImage(cgImage: cgImage, size: NSSize(width: cgImage.width, height: cgImage.height)))
        #else
        return Image(uiImage: UIImage(cgImage: cgImage))
        #endif
    }
}
