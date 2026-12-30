import SwiftUI

/// Pairing: scan the QR `milo pair` draws, or type the address and the code. The
/// scan is the friendlier half and comes first — the address is the part nobody
/// wants to type.
struct PairingView: View {
    @Environment(AppModel.self) private var model
    @State private var scanning = false

    private var canPair: Bool {
        !model.pairingCode.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !model.pairingHost.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        @Bindable var model = model
        ScrollView {
            VStack(spacing: MiloTheme.Space.five) {
                VStack(spacing: MiloTheme.Space.three) {
                    MiloMark(size: 44)
                        .frame(width: 72, height: 72)
                        .miloGlassCard(radius: MiloTheme.Radius.xl)
                    Text("Milo")
                        .font(MiloTheme.Text.title)
                        .foregroundStyle(MiloTheme.foreground)
                    Text("Pair this phone with the Milo daemon on your machine.")
                        .font(MiloTheme.Text.base)
                        .foregroundStyle(MiloTheme.mutedStrong)
                        .multilineTextAlignment(.center)
                }
                .padding(.top, MiloTheme.Space.six)

                MiloWideButton(
                    title: "Scan QR code",
                    systemImage: "qrcode.viewfinder",
                    primary: true
                ) {
                    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
                    scanning = true
                }

                VStack(alignment: .leading, spacing: MiloTheme.Space.four) {
                    Text("Or connect manually")
                        .font(MiloTheme.Text.small.weight(.semibold))
                        .foregroundStyle(MiloTheme.mutedStrong)

                    MiloField(
                        label: "Address",
                        text: $model.pairingHost,
                        placeholder: "192.168.1.20:7717",
                        keyboard: .URL
                    )
                    MiloField(
                        label: "Code",
                        text: $model.pairingCode,
                        placeholder: "000000",
                        keyboard: .numberPad
                    )

                    if let error = model.pairingError {
                        Text(error)
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.danger)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }

                    MiloWideButton(
                        title: model.pairing ? "Pairing…" : "Pair",
                        primary: canPair,
                        busy: model.pairing
                    ) {
                        Task { await model.pair() }
                    }
                    .disabled(!canPair)
                }
                .padding(MiloTheme.Space.four)
                .miloGlassCard(radius: MiloTheme.Radius.lg)
            }
            .padding(MiloTheme.Space.five)
        }
        .scrollBounceBehavior(.basedOnSize)
        .scrollDismissesKeyboard(.interactively)
        .miloWallpaperBackground()
        .sheet(isPresented: $scanning) {
            QRScannerSheet { code in
                Task { await model.pair(scanned: code) }
            }
        }
    }
}
