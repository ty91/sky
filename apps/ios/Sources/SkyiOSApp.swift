import SkyKit
import SwiftUI

@main
struct SkyiOSApp: App {
    @StateObject private var connectionModel = SkyConnectionModel(
        secretStore: KeychainSecretStore()
    )

    private var appVersion: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0.0.0"
    }

    private var buildNumber: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "0"
    }

    var body: some Scene {
        WindowGroup {
            NavigationStack {
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        GroupBox {
                            ConnectionPanelView(model: connectionModel)
                        }
                        GroupBox {
                            VStack(alignment: .leading, spacing: 6) {
                                LabeledContent("Version", value: appVersion)
                                LabeledContent("Build", value: buildNumber)
                            }
                            .padding()
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                    .padding()
                }
                .navigationTitle("Sky")
            }
        }
    }
}
