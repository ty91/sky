import SkyCoreFFI
import SwiftUI

public struct ConnectionPanelView: View {
    @ObservedObject public var model: SkyConnectionModel

    public init(model: SkyConnectionModel) {
        self.model = model
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                endpointField
                Button {
                    Task {
                        await model.checkConnection()
                    }
                } label: {
                    if model.isChecking {
                        ProgressView()
                            .controlSize(.small)
                    } else {
                        Text(model.health == nil ? "Connect" : "Refresh")
                    }
                }
                .disabled(model.isChecking)
            }

            VStack(alignment: .leading, spacing: 6) {
                LabeledContent("Core", value: model.coreVersionText)

                if let health = model.health {
                    LabeledContent("Status", value: health.reachable ? "Connected" : "Unreachable")
                    LabeledContent("Endpoint", value: health.endpoint)

                    if let status = health.status {
                        LabeledContent("Instance", value: status.instanceId)
                        LabeledContent(
                            "Process",
                            value: "\(status.process.state) (PID \(status.process.pid))"
                        )
                        LabeledContent("Runtime", value: status.runtime.state)
                        LabeledContent("Active Work", value: String(status.activeWorkCount))

                        if let productVersion = status.productVersion {
                            LabeledContent("Version", value: productVersion)
                        }
                    }
                }
            }

            if let errorMessage = model.errorMessage {
                Text(errorMessage)
                    .foregroundStyle(.red)
                    .textSelection(.enabled)
            }
        }
        .padding()
    }

    @ViewBuilder
    private var endpointField: some View {
        #if os(iOS)
        TextField("Endpoint", text: $model.endpointURL)
            .textFieldStyle(.roundedBorder)
            .textInputAutocapitalization(.never)
            .keyboardType(.URL)
            .autocorrectionDisabled()
        #else
        TextField("Endpoint", text: $model.endpointURL)
            .textFieldStyle(.roundedBorder)
        #endif
    }
}
