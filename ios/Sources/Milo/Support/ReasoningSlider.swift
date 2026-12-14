import SwiftUI

/// How hard the model thinks, as one sliding pill with a stop per level. The model picker
/// and the settings page both draw it from here, so the choice is asked in one shape.
///
/// The levels are the daemon's own list, sent with the handshake.
struct ReasoningSlider: View {
    let efforts: [String]
    let value: String
    let onChange: (String) -> Void

    @Namespace private var thumb

    @ViewBuilder var body: some View {
        if !efforts.isEmpty {
            HStack(spacing: 2) {
                ForEach(efforts, id: \.self) { level in
                    let selected = level == value
                    Button {
                        guard level != value else { return }
                        onChange(level)
                    } label: {
                        Text(SettingsWording.of(level))
                            .font(MiloTheme.Text.small.weight(selected ? .semibold : .medium))
                            .foregroundStyle(selected ? MiloTheme.accentOn : MiloTheme.muted)
                            .lineLimit(1)
                            .minimumScaleFactor(0.85)
                            .frame(maxWidth: .infinity)
                            .frame(height: 32)
                            .background {
                                if selected {
                                    Capsule()
                                        .fill(MiloTheme.accent)
                                        .matchedGeometryEffect(id: "effort", in: thumb)
                                }
                            }
                            .contentShape(Capsule())
                    }
                    .buttonStyle(PressableStyle())
                    .disabled(efforts.count < 2)
                }
            }
            .padding(3)
            .background(Color(.secondarySystemFill), in: Capsule())
            .animation(.snappy(duration: 0.24), value: value)
            .accessibilityElement(children: .contain)
            .accessibilityLabel("Reasoning effort")
            .accessibilityValue(SettingsWording.of(value))
            .sensoryFeedback(.selection, trigger: value)
        }
    }
}
