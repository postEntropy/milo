import SwiftUI

struct CrewAvatarModel: Decodable, Hashable, Sendable {
    var shape: String
    var eyes: String
    var accessory: String
    var palette: String

    static let shapes = ["orb", "pebble", "capsule", "droplet", "puff", "gem", "dome", "star"]
    static let eyesList = ["capsule", "happy", "curious", "visor", "wink", "spark"]
    static let accessories = ["none", "antenna", "sprout", "glasses", "headphones", "crown"]
    static let palettes = MiloPaletteId.allCases.map(\.rawValue)

    static let fallback = CrewAvatarModel(shape: "orb", eyes: "capsule", accessory: "none", palette: "peach")

    private static func hashSeed(_ seed: String) -> UInt32 {
        var h: UInt32 = 2_166_136_261
        for unit in seed.utf16 {
            h ^= UInt32(unit)
            h = h &* 16_777_619
        }
        return h
    }

    static func fromSeed(id: String, name: String = "") -> CrewAvatarModel {
        let h1 = Int(hashSeed("\(id):\(name)"))
        let h2 = Int(hashSeed("\(name):\(id):eyes"))
        let h3 = Int(hashSeed("\(id):acc:\(name)"))
        let h4 = Int(hashSeed("\(name):pal:\(id)"))
        return CrewAvatarModel(
            shape: shapes[h1 % shapes.count],
            eyes: eyesList[h2 % eyesList.count],
            accessory: accessories[h3 % accessories.count],
            palette: palettes[h4 % palettes.count]
        )
    }

    static func shuffled(from current: CrewAvatarModel? = nil) -> CrewAvatarModel {
        for _ in 0..<8 {
            let next = CrewAvatarModel(
                shape: shapes.randomElement() ?? "orb",
                eyes: eyesList.randomElement() ?? "capsule",
                accessory: accessories.randomElement() ?? "none",
                palette: palettes.randomElement() ?? "peach"
            )
            if current == nil || next.shape != current?.shape || next.eyes != current?.eyes || next.palette != current?.palette {
                return next
            }
        }
        return fromSeed(id: UUID().uuidString)
    }

    func with(shape: String? = nil, eyes: String? = nil, accessory: String? = nil, palette: String? = nil) -> CrewAvatarModel {
        CrewAvatarModel(
            shape: shape ?? self.shape,
            eyes: eyes ?? self.eyes,
            accessory: accessory ?? self.accessory,
            palette: palette ?? self.palette
        )
    }

    static func resolved(wire: CrewAvatarWire?, id: String, name: String = "") -> CrewAvatarModel {
        let base = fromSeed(id: id, name: name)
        guard let wire else { return base }
        return base.with(
            shape: wire.shape,
            eyes: wire.eyes,
            accessory: wire.accessory,
            palette: wire.palette
        )
    }

    var traitSummary: String {
        let color = MiloPaletteId.resolve(palette).label
        let body = shape.capitalized
        let gaze = "\(eyes.capitalized) eyes"
        if accessory == "none" {
            return "\(color) · \(body) · \(gaze)"
        }
        return "\(color) · \(body) · \(gaze) · \(accessory.capitalized)"
    }
}

private struct CrewGuidance: Decodable, Identifiable {
    let id: String
    let text: String
    let at: Double?
    let appliedAt: Double?
}

private struct CrewAssignment: Decodable, Identifiable {
    let id: String
    let sessionId: String
    let mission: String
    let model: String
    let provider: String?
    let state: String
    let startedAt: Double?
    let finishedAt: Double?
    let report: String?
    let stopRequestedAt: Double?
    let guidance: [CrewGuidance]?
}

private struct BotToolsPolicy: Decodable, Equatable {
    let mode: String
    let names: [String]?
}

private struct BotSkillsPolicy: Decodable, Equatable {
    let mode: String
    let names: [String]?
}

private struct BotEnvironment: Decodable, Equatable {
    let provider: String?
    let model: String?
    let reasoningEffort: String?
    let browserProfile: String?
    let googleAccount: String?
    let tools: BotToolsPolicy?
    let mcpServers: [String]?
    let skills: BotSkillsPolicy?
    let project: String?
    let memory: String?
}

private struct CrewGoogleAccountOption: Decodable, Identifiable {
    let name: String
    let email: String?
    let access: String
    var id: String { name }
}

private struct CrewEnvironmentOptions: Decodable {
    let tools: [String]
    let mcpServers: [String]
    let skills: [String]
    let browserProfiles: [String]
    let googleAccounts: [CrewGoogleAccountOption]?
    let projects: [ProjectOption]
    let providers: [ProviderOption]
    let reasoningEfforts: [String]
    let memoryModes: [String]

    struct ProjectOption: Decodable, Identifiable {
        let id: String
        let name: String
        let path: String
        let error: String?
    }

    struct ProviderOption: Decodable, Identifiable {
        let id: String
        let name: String
        let configured: Bool
        let models: [String]?
    }
}

private struct CrewRemoveResult: Decodable {
    let removed: Bool
    let retainedBrowserProfile: String?
}

private struct CrewBot: Decodable, Identifiable {
    let id: String
    let name: String
    let handle: String?
    let instructions: String?
    let createdAt: Double?
    let ephemeral: Bool?
    let archivedAt: Double?
    let avatar: CrewAvatarModel?
    let environment: BotEnvironment?
    let assignments: [CrewAssignment]

    var isArchived: Bool {
        archivedAt != nil
    }

    var resolvedAvatar: CrewAvatarModel {
        avatar ?? .fromSeed(id: id, name: name)
    }

    var latestAssignment: CrewAssignment? {
        assignments.last
    }

    var currentState: String {
        latestAssignment?.state ?? "available"
    }

    var lastActivityAt: Double? {
        if let latest = latestAssignment {
            return latest.finishedAt ?? latest.startedAt ?? createdAt
        }
        return createdAt
    }
}

private struct TriggerRunView: Decodable, Identifiable {
    let id: String
    let startedAt: Double
    let finishedAt: Double?
    let sessionId: String?
    let eventKey: String
    let eventSummary: String
    let eventCount: Int?
    let result: String
    let report: String?
    let failure: String?
    let deliveryError: String?
}

private struct TriggerStateView: Decodable {
    let lastCheckedAt: Double?
    let lastFiredAt: Double?
    let nextCheckAt: Double?
    let consecutiveErrors: Int
    let lastError: String?
    let autoPausedReason: String?
}

private struct PublicTriggerSource: Decodable {
    let kind: String
    let path: String?
    let account: String?
}

private struct BotTriggerView: Decodable, Identifiable {
    let id: String
    let botId: String
    let name: String
    let enabled: Bool
    let source: PublicTriggerSource
    let prompt: String?
    let mode: String
    let silent: Bool?
    let allow: [String]
    let createdAt: Double
    let state: TriggerStateView
    let runs: [TriggerRunView]
    let sourceLabel: String
    let targetLabel: String
    let status: String
}

private struct TriggerFireAck: Decodable {
    let ok: Bool
    let runId: String
}

private enum CrewPage: Hashable { case bot(String) }

struct CrewBotAvatar: View {
    let avatar: CrewAvatarModel
    var state: String? = nil
    var size: CGFloat = 36
    var animated: Bool = false

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase

    private var blinkPhaseOffset: Double {
        var h: UInt32 = 2166136261
        for b in "\(avatar.shape):\(avatar.eyes):\(avatar.palette)".utf8 {
            h = (h ^ UInt32(b)) &* 16777619
        }
        return Double(h % 370) / 100.0
    }

    var body: some View {
        let preset = MiloPaletteId.resolve(avatar.palette).preset
        let top = Color.hex(preset.logoTop)
        let bottom = Color.hex(preset.logoBottom)
        let gradient = LinearGradient(colors: [top, bottom], startPoint: .topLeading, endPoint: .bottomTrailing)
        let shouldAnimate = animated && !reduceMotion && scenePhase == .active

        Group {
            if shouldAnimate {
                TimelineView(.animation(minimumInterval: 1.0 / 30.0)) { timeline in
                    let t = timeline.date.timeIntervalSinceReferenceDate
                    let speed = state == "running" ? 3.2 : 1.9
                    let floatY = sin(t * speed + blinkPhaseOffset) * (state == "running" ? 1.5 : 0.9)
                    let cycle = (t + blinkPhaseOffset).truncatingRemainder(dividingBy: 4.1)
                    let blinking = cycle > 3.94
                    avatarStage(top: top, bottom: bottom, floatY: floatY, blinking: blinking)
                }
            } else {
                avatarStage(top: top, bottom: bottom, floatY: 0, blinking: false)
            }
        }
        .frame(width: size, height: size)
        .overlay(alignment: .bottomTrailing) {
            if state == "running" {
                Circle()
                    .fill(gradient)
                    .frame(width: max(8, size * 0.22), height: max(8, size * 0.22))
                    .overlay(
                        Circle().stroke(MiloTheme.background, lineWidth: max(1.5, size * 0.04))
                    )
            }
        }
        .accessibilityHidden(true)
    }

    private func avatarStage(top: Color, bottom: Color, floatY: Double, blinking: Bool) -> some View {
        let unit = size / 35.0
        return ZStack {
            if size >= 64 {
                let shadowScale = CGFloat(1.0 - max(-0.12, min(0.12, floatY * 0.05)))
                Ellipse()
                    .fill(bottom.opacity(0.22))
                    .frame(width: 18.0 * shadowScale * unit, height: 2.6 * unit)
                    .offset(y: size * 0.5 + 1.5 * unit)
            }
            avatarCanvas(top: top, bottom: bottom, blinking: blinking)
                .offset(y: CGFloat(floatY) * unit)
        }
    }

    private func avatarCanvas(top: Color, bottom: Color, blinking: Bool) -> some View {
        Canvas { context, canvasSize in
            let s = min(canvasSize.width, canvasSize.height) / 35.0
            func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint { CGPoint(x: (x - 2.5) * s, y: (y - 1.5) * s) }
            func rect(_ x: CGFloat, _ y: CGFloat, _ w: CGFloat, _ h: CGFloat) -> CGRect {
                CGRect(x: (x - 2.5) * s, y: (y - 1.5) * s, width: w * s, height: h * s)
            }

            let bodyPath: Path = {
                var p = Path()
                switch avatar.shape {
                case "pebble":
                    p.addRoundedRect(in: rect(6.5, 7.5, 27, 27), cornerSize: CGSize(width: 9.5 * s, height: 9.5 * s))
                case "capsule":
                    p.addRoundedRect(in: rect(8.5, 6, 23, 29), cornerSize: CGSize(width: 11.5 * s, height: 11.5 * s))
                case "droplet":
                    p.move(to: pt(20, 5.5))
                    p.addCurve(to: pt(33.5, 23.8), control1: pt(27.5, 12.6), control2: pt(33.5, 17.4))
                    p.addCurve(to: pt(20, 35.5), control1: pt(33.5, 30.26), control2: pt(27.46, 35.5))
                    p.addCurve(to: pt(6.5, 23.8), control1: pt(12.54, 35.5), control2: pt(6.5, 30.26))
                    p.addCurve(to: pt(20, 5.5), control1: pt(6.5, 17.4), control2: pt(12.5, 12.6))
                    p.closeSubpath()
                case "puff":
                    p.move(to: pt(20, 6.5))
                    p.addCurve(to: pt(27.8, 11.2), control1: pt(23.8, 6.5), control2: pt(26.8, 8.3))
                    p.addCurve(to: pt(33.8, 19.8), control1: pt(31.6, 12.2), control2: pt(33.8, 15.2))
                    p.addCurve(to: pt(28.8, 28.6), control1: pt(33.8, 23.8), control2: pt(31.8, 26.8))
                    p.addCurve(to: pt(20, 34.5), control1: pt(26.8, 32.4), control2: pt(23.8, 34.5))
                    p.addCurve(to: pt(11.2, 28.6), control1: pt(16.2, 34.5), control2: pt(13.2, 32.4))
                    p.addCurve(to: pt(6.2, 19.8), control1: pt(8.2, 26.8), control2: pt(6.2, 23.8))
                    p.addCurve(to: pt(12.2, 11.2), control1: pt(6.2, 15.2), control2: pt(8.4, 12.2))
                    p.addCurve(to: pt(20, 6.5), control1: pt(13.2, 8.3), control2: pt(16.2, 6.5))
                case "gem":
                    p.move(to: pt(14.2, 7))
                    p.addLine(to: pt(25.8, 7))
                    p.addLine(to: pt(33, 14.2))
                    p.addLine(to: pt(33, 26.8))
                    p.addLine(to: pt(25.8, 34))
                    p.addLine(to: pt(14.2, 34))
                    p.addLine(to: pt(7, 26.8))
                    p.addLine(to: pt(7, 14.2))
                    p.closeSubpath()
                case "dome":
                    p.move(to: pt(7, 22.5))
                    p.addCurve(to: pt(20, 7.5), control1: pt(7, 13.2), control2: pt(12.4, 7.5))
                    p.addCurve(to: pt(33, 22.5), control1: pt(27.6, 7.5), control2: pt(33, 13.2))
                    p.addLine(to: pt(33, 29.5))
                    p.addCurve(to: pt(28.5, 34), control1: pt(33, 32), control2: pt(31, 34))
                    p.addLine(to: pt(11.5, 34))
                    p.addCurve(to: pt(7, 29.5), control1: pt(9, 34), control2: pt(7, 32))
                    p.closeSubpath()
                case "star":
                    p.move(to: pt(20, 6.5))
                    p.addCurve(to: pt(33.5, 20.5), control1: pt(22.8, 12.8), control2: pt(27.2, 17.2))
                    p.addCurve(to: pt(20, 34.5), control1: pt(27.2, 23.8), control2: pt(22.8, 28.2))
                    p.addCurve(to: pt(6.5, 20.5), control1: pt(17.2, 28.2), control2: pt(12.8, 23.8))
                    p.addCurve(to: pt(20, 6.5), control1: pt(12.8, 17.2), control2: pt(17.2, 12.8))
                default:
                    p.addEllipse(in: rect(6.5, 7.5, 27, 27))
                }
                return p
            }()

            let bodyGradient: GraphicsContext.Shading = .linearGradient(
                Gradient(colors: [top, bottom]),
                startPoint: pt(8, 6),
                endPoint: pt(32, 35)
            )
            context.fill(bodyPath, with: bodyGradient)
            if avatar.shape == "gem" || avatar.shape == "star" {
                let edgeWidth = (avatar.shape == "star" ? 3.5 : 2.5) * s
                context.stroke(bodyPath, with: bodyGradient, style: StrokeStyle(lineWidth: edgeWidth, lineJoin: .round))
            }
            context.drawLayer { layer in
                layer.clip(to: bodyPath)
                var shine = Path()
                shine.addEllipse(in: rect(11, 9.5, 13, 6))
                layer.fill(shine, with: .color(.white.opacity(0.22)))
            }

            if blinking && avatar.eyes != "visor" {
                var closed = Path()
                closed.move(to: pt(12.6, 20.5))
                closed.addLine(to: pt(17.4, 20.5))
                closed.move(to: pt(22.6, 20.5))
                closed.addLine(to: pt(27.4, 20.5))
                context.stroke(closed, with: .color(.white), style: StrokeStyle(lineWidth: 2.3 * s, lineCap: .round))
            } else {
                switch avatar.eyes {
                case "happy":
                    var arcs = Path()
                    arcs.move(to: pt(12.2, 21.8))
                    arcs.addQuadCurve(to: pt(18, 21.8), control: pt(15.1, 16.6))
                    arcs.move(to: pt(22, 21.8))
                    arcs.addQuadCurve(to: pt(27.8, 21.8), control: pt(24.9, 16.6))
                    context.stroke(arcs, with: .color(.white), style: StrokeStyle(lineWidth: 2.5 * s, lineCap: .round))
                case "curious":
                    context.fill(Path(ellipseIn: rect(12.2, 18.2, 5.6, 5.6)), with: .color(.white))
                    context.fill(Path(ellipseIn: rect(22.8, 17.6, 4.0, 4.0)), with: .color(.white))
                    var brow = Path()
                    brow.move(to: pt(22.3, 15.8))
                    brow.addQuadCurve(to: pt(27.3, 15.8), control: pt(24.8, 14.3))
                    context.stroke(brow, with: .color(.white), style: StrokeStyle(lineWidth: 1.7 * s, lineCap: .round))
                case "visor":
                    let visor = Path(roundedRect: rect(9.8, 16.4, 20.4, 7.6), cornerSize: CGSize(width: 3.8 * s, height: 3.8 * s))
                    context.fill(visor, with: .color(Color.black.opacity(0.68)))
                    let eyeH: CGFloat = blinking ? 1.1 : 2.6
                    let eyeY: CGFloat = blinking ? 19.6 : 18.9
                    context.fill(Path(roundedRect: rect(13.2, eyeY, 4.4, eyeH), cornerSize: CGSize(width: 1.3 * s, height: 1.3 * s)), with: .color(.white))
                    context.fill(Path(roundedRect: rect(22.4, eyeY, 4.4, eyeH), cornerSize: CGSize(width: 1.3 * s, height: 1.3 * s)), with: .color(.white))
                case "wink":
                    var wink = Path()
                    wink.move(to: pt(12.5, 18.4))
                    wink.addLine(to: pt(16.7, 20.6))
                    wink.addLine(to: pt(12.5, 22.8))
                    context.stroke(wink, with: .color(.white), style: StrokeStyle(lineWidth: 2.4 * s, lineCap: .round, lineJoin: .round))
                    context.fill(Path(roundedRect: rect(22.8, 16.4, 3.6, 8.2), cornerSize: CGSize(width: 1.8 * s, height: 1.8 * s)), with: .color(.white))
                case "spark":
                    for cx in [15.2, 24.8] {
                        var star = Path()
                        star.move(to: pt(cx, 15.8))
                        star.addLine(to: pt(cx + 1.1, 19.1))
                        star.addLine(to: pt(cx + 4.4, 20.2))
                        star.addLine(to: pt(cx + 1.1, 21.3))
                        star.addLine(to: pt(cx, 24.6))
                        star.addLine(to: pt(cx - 1.1, 21.3))
                        star.addLine(to: pt(cx - 4.4, 20.2))
                        star.addLine(to: pt(cx - 1.1, 19.1))
                        star.closeSubpath()
                        context.fill(star, with: .color(.white))
                    }
                default:
                    context.fill(Path(roundedRect: rect(13.4, 16.4, 3.6, 8.2), cornerSize: CGSize(width: 1.8 * s, height: 1.8 * s)), with: .color(.white))
                    context.fill(Path(roundedRect: rect(23.0, 16.4, 3.6, 8.2), cornerSize: CGSize(width: 1.8 * s, height: 1.8 * s)), with: .color(.white))
                }
            }

            switch avatar.accessory {
            case "antenna":
                var stem = Path()
                stem.move(to: pt(20, 7.5))
                stem.addLine(to: pt(20, 4.0))
                context.stroke(stem, with: .color(top), style: StrokeStyle(lineWidth: 2.2 * s, lineCap: .round))
                context.fill(Path(ellipseIn: rect(18.0, 1.7, 4.0, 4.0)), with: .color(bottom))
            case "sprout":
                var stem = Path()
                stem.move(to: pt(20, 8.0))
                stem.addLine(to: pt(20, 4.4))
                context.stroke(stem, with: .color(Color.hex(0x3D9B83)), style: StrokeStyle(lineWidth: 2.0 * s, lineCap: .round))
                var leftLeaf = Path()
                leftLeaf.move(to: pt(20, 5.2))
                leftLeaf.addCurve(to: pt(14.8, 6.4), control1: pt(16.6, 2.2), control2: pt(13.5, 3.6))
                leftLeaf.addCurve(to: pt(20, 5.2), control1: pt(16.4, 8.0), control2: pt(19.0, 6.6))
                context.fill(leftLeaf, with: .color(Color.hex(0x73A66A)))
                var rightLeaf = Path()
                rightLeaf.move(to: pt(20, 5.2))
                rightLeaf.addCurve(to: pt(25.2, 6.4), control1: pt(23.4, 2.2), control2: pt(26.5, 3.6))
                rightLeaf.addCurve(to: pt(20, 5.2), control1: pt(23.6, 8.0), control2: pt(21.0, 6.6))
                context.fill(rightLeaf, with: .color(Color.hex(0x83CBB0)))
            case "glasses":
                let leftLens = Path(roundedRect: rect(10.0, 15.8, 9.2, 9.2), cornerSize: CGSize(width: 3.4 * s, height: 3.4 * s))
                let rightLens = Path(roundedRect: rect(20.8, 15.8, 9.2, 9.2), cornerSize: CGSize(width: 3.4 * s, height: 3.4 * s))
                context.fill(leftLens, with: .color(.black.opacity(0.14)))
                context.fill(rightLens, with: .color(.black.opacity(0.14)))
                context.stroke(leftLens, with: .color(.white.opacity(0.92)), lineWidth: 1.5 * s)
                context.stroke(rightLens, with: .color(.white.opacity(0.92)), lineWidth: 1.5 * s)
                var bridge = Path()
                bridge.move(to: pt(19.2, 19.8))
                bridge.addLine(to: pt(20.8, 19.8))
                context.stroke(bridge, with: .color(.white.opacity(0.92)), style: StrokeStyle(lineWidth: 1.5 * s, lineCap: .round))
            case "headphones":
                var band = Path()
                band.addArc(center: pt(20, 20), radius: 12.6 * s, startAngle: .degrees(180), endAngle: .degrees(0), clockwise: false)
                context.stroke(band, with: .color(top), style: StrokeStyle(lineWidth: 2.3 * s, lineCap: .round))
                context.fill(Path(roundedRect: rect(4, 16.8, 3.8, 8.6), cornerSize: CGSize(width: 1.9 * s, height: 1.9 * s)), with: .color(top))
                context.fill(Path(roundedRect: rect(32.2, 16.8, 3.8, 8.6), cornerSize: CGSize(width: 1.9 * s, height: 1.9 * s)), with: .color(top))
            case "crown":
                var crown = Path()
                crown.move(to: pt(13.8, 8.4))
                crown.addLine(to: pt(15.2, 3.2))
                crown.addLine(to: pt(20, 6.4))
                crown.addLine(to: pt(24.8, 3.2))
                crown.addLine(to: pt(26.2, 8.4))
                crown.closeSubpath()
                context.fill(crown, with: .color(Color.hex(0xE9AF56)))
                context.stroke(crown, with: .color(Color.hex(0xD96B36)), style: StrokeStyle(lineWidth: 0.9 * s, lineJoin: .round))
            default:
                break
            }
        }
    }
}

private struct CrewAvatarStack: View {
    let bots: [CrewBot]
    var limit: Int = 5
    var size: CGFloat = 32
    var animated: Bool = false

    var body: some View {
        HStack(spacing: -2) {
            ForEach(bots.prefix(limit)) { bot in
                CrewBotAvatar(avatar: bot.resolvedAvatar, size: size, animated: animated)
            }
        }
    }
}

private struct IdentifiableBotId: Identifiable {
    let id: String
}

struct CrewView: View {
    let account: Account
    var externalPath: Binding<NavigationPath>? = nil
    var onChatWithBot: (String) -> Void = { _ in }
    @Environment(\.scenePhase) private var scenePhase
    @Environment(AppModel.self) private var model
    @State private var bots: [CrewBot] = []
    @State private var triggers: [BotTriggerView] = []
    @State private var envOptions: CrewEnvironmentOptions?
    @State private var optionsError: String?
    @State private var localPath = NavigationPath()
    @State private var activeBotPageId: String?
    @State private var error: String?
    @State private var notice: String?
    @State private var refreshError: String?
    @State private var refreshErrorIsConnection = false
    @State private var loading = true
    @State private var busy = false
    @State private var refreshGeneration = 0
    @State private var customizingBot: IdentifiableBotId?
    @State private var editingEnvBot: CrewBot?
    @State private var expandedMissions: Set<String> = []
    @State private var expandedTriggers: Set<String> = []
    @State private var creatingBot = false
    @State private var newBotName = ""
    @State private var newBotHandle = ""
    @State private var newBotInstructions = ""
    @State private var newBotAvatar = CrewAvatarModel.shuffled()
    @State private var editingProfileBot: CrewBot?
    @State private var profileNameDraft = ""
    @State private var profileHandleDraft = ""
    @State private var profileInstructionsDraft = ""
    @State private var renameDraft = ""
    @State private var guidanceDraft = ""
    @State private var renaming: CrewBot?
    @State private var removingBot: CrewBot?
    @State private var removingTrigger: BotTriggerView?
    @State private var openRun: RoutineRun?
    @State private var runName = ""

    private var sortedBots: [CrewBot] {
        bots.sorted { lhs, rhs in
            let lRunning = lhs.currentState == "running"
            let rRunning = rhs.currentState == "running"
            if lRunning != rRunning { return lRunning }
            return (lhs.lastActivityAt ?? 0) > (rhs.lastActivityAt ?? 0)
        }
    }

    private func pushPage(_ page: CrewPage) {
        if let externalPath {
            externalPath.wrappedValue.append(page)
        } else {
            localPath.append(page)
        }
    }

    var body: some View {
        Group {
            if externalPath != nil {
                crewContent
            } else {
                NavigationStack(path: $localPath) {
                    crewContent
                }
            }
        }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            while !Task.isCancelled {
                await refresh()
                do { try await Task.sleep(for: .seconds(3)) } catch { break }
            }
        }
        .onChange(of: model.onlineEpoch) { _, _ in
            Task { await refresh() }
        }
        .onChange(of: model.crewTick) { _, _ in
            Task { await refresh() }
        }
        .alert("Rename bot", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField("Name", text: $renameDraft)
            Button("Save") {
                if let bot = renaming {
                    let name = renameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !name.isEmpty { Task { await rename(bot.id, name: name) } }
                }
            }
            Button("Cancel", role: .cancel) {}
        }
        .confirmationDialog(
            "Remove bot “\(removingBot?.name ?? "")”?",
            isPresented: Binding(get: { removingBot != nil }, set: { if !$0 { removingBot = nil } }),
            titleVisibility: .visible
        ) {
            Button("Remove", role: .destructive) {
                if let bot = removingBot {
                    removingBot = nil
                    Task { await remove(bot.id) }
                }
            }
        } message: {
            Text("This also deletes its assignment history, triggers, and private saved memories. Any named browser profile is kept on disk.")
        }
        .confirmationDialog(
            "Remove trigger “\(removingTrigger?.name ?? "")”?",
            isPresented: Binding(get: { removingTrigger != nil }, set: { if !$0 { removingTrigger = nil } }),
            titleVisibility: .visible
        ) {
            Button("Remove", role: .destructive) {
                if let trigger = removingTrigger {
                    removingTrigger = nil
                    Task { await removeTrigger(trigger.id) }
                }
            }
        }
        .sheet(item: $customizingBot) { item in
            if let bot = bots.first(where: { $0.id == item.id }) {
                BotAppearanceSheet(
                    bot: bot,
                    busy: busy,
                    onShuffle: { Task { await updateAvatar(bot.id, field: "shuffle") } },
                    onSelect: { field, value in
                        Task { await updateAvatar(bot.id, field: field, value: value) }
                    }
                )
            }
        }
        .sheet(item: $openRun) { run in RunDetail(run: run, name: runName) }
        .sheet(isPresented: $creatingBot) {
            BotFormSheet(
                title: "New bot",
                subtitle: "Give your teammate a name, @handle, and permanent instructions.",
                submitLabel: busy ? "Creating…" : "Create bot",
                submitSymbol: "plus",
                avatar: newBotAvatar,
                onShuffle: { newBotAvatar = .shuffled(from: newBotAvatar) },
                showStarters: true,
                name: $newBotName,
                handle: $newBotHandle,
                instructions: $newBotInstructions,
                busy: busy,
                error: error
            ) {
                Task {
                    if let created = await createBot() {
                        creatingBot = false
                        pushPage(.bot(created.id))
                    }
                }
            }
        }
        .sheet(item: $editingProfileBot) { bot in
            BotFormSheet(
                title: "Bot profile",
                subtitle: "Update name, mention handle, and permanent instructions.",
                submitLabel: busy ? "Saving…" : "Save changes",
                submitSymbol: nil,
                avatar: bot.resolvedAvatar,
                onShuffle: nil,
                showStarters: false,
                name: $profileNameDraft,
                handle: $profileHandleDraft,
                instructions: $profileInstructionsDraft,
                busy: busy,
                error: error
            ) {
                Task {
                    if await saveProfile(bot.id) {
                        editingProfileBot = nil
                    }
                }
            }
        }
        .sheet(item: $editingEnvBot) { bot in
            BotEnvironmentEditorSheet(
                bot: bot,
                options: envOptions,
                optionsError: optionsError,
                busy: busy,
                error: error,
                onRetryOptions: {
                    Task { await refresh() }
                },
                onSave: { patch in
                    Task {
                        if await saveEnvironment(bot.id, patch: patch) {
                            editingEnvBot = nil
                        }
                    }
                },
                onReset: {
                    Task {
                        if await resetEnvironment(bot.id) {
                            editingEnvBot = nil
                        }
                    }
                }
            )
        }
    }

    private var crewContent: some View {
        let visibleRefreshError = (refreshErrorIsConnection && model.connectionLine != nil) ? nil : refreshError
        return CrewHome(
            bots: sortedBots,
            loading: loading,
            error: error ?? visibleRefreshError,
            notice: notice,
            isTab: externalPath == nil,
            onDismissError: { error = nil; refreshError = nil; refreshErrorIsConnection = false },
            onDismissNotice: { notice = nil },
            onNewBot: {
                error = nil
                newBotName = ""
                newBotHandle = ""
                newBotInstructions = ""
                newBotAvatar = .shuffled()
                creatingBot = true
            },
            onRefresh: { await refresh() },
            botCard: { bot in
                botCard(bot) {
                    guidanceDraft = ""
                    expandedMissions = []
                    pushPage(.bot(bot.id))
                }
            }
        )
        .toolbar(externalPath != nil ? .visible : .hidden, for: .navigationBar)
        .navigationBarTitleDisplayMode(.inline)
        .navigationDestination(for: CrewPage.self) { page in
            switch page {
            case .bot(let id):
                Group {
                    if let bot = bots.first(where: { $0.id == id }) {
                        botDetailPage(bot)
                    } else {
                        missingPage("Bot not found.")
                    }
                }
                .miloTabBarHidden(true)
                .onAppear { activeBotPageId = id }
                .onDisappear {
                    if activeBotPageId == id { activeBotPageId = nil }
                }
            }
        }
    }

    // MARK: - Home Cards

    private func botCard(_ bot: CrewBot, action: @escaping () -> Void) -> some View {
        let last = bot.latestAssignment
        let state = bot.currentState
        let isRunning = state == "running"
        let isAlert = state == "failed" || state == "interrupted"
        let botTriggers = triggers.filter { $0.botId == bot.id }
        let erroredTriggers = botTriggers.filter { $0.status == "error" }.count
        let activeTriggers = botTriggers.filter(\.enabled).count
        let preset = MiloPaletteId.resolve(bot.resolvedAvatar.palette).preset
        let haloTone = Color.hex(preset.logoTop)

        return Button(action: action) {
            HStack(alignment: .center, spacing: MiloTheme.Space.four) {
                ZStack {
                    RoundedRectangle(cornerRadius: MiloTheme.Radius.md)
                        .fill(haloTone.opacity(0.13))
                        .frame(width: 68, height: 68)
                    CrewBotAvatar(
                        avatar: bot.resolvedAvatar,
                        state: state,
                        size: 56,
                        animated: isRunning
                    )
                }

                VStack(alignment: .leading, spacing: MiloTheme.Space.one + 1) {
                    HStack(alignment: .firstTextBaseline, spacing: MiloTheme.Space.two) {
                        Text(bot.name)
                            .font(MiloTheme.Text.body.weight(.semibold))
                            .foregroundStyle(MiloTheme.foreground)
                            .lineLimit(1)

                        if let handle = bot.handle, !handle.isEmpty {
                            Text("@\(handle)")
                                .font(MiloTheme.Text.meta.monospaced())
                                .foregroundStyle(MiloTheme.muted)
                                .lineLimit(1)
                        }

                        if isRunning {
                            statusBadge("Working", tone: MiloTheme.accent)
                        } else if isAlert {
                            statusBadge(state, tone: statusTone(state))
                        }

                        Spacer(minLength: MiloTheme.Space.two)

                        if let at = bot.lastActivityAt {
                            Text(RelativeTime.when(at))
                                .font(MiloTheme.Text.meta)
                                .foregroundStyle(MiloTheme.muted)
                        }
                    }

                    Text(previewLine(for: last))
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.mutedStrong)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)

                    if !botTriggers.isEmpty || bot.environment?.browserProfile != nil || bot.environment?.googleAccount != nil || (bot.environment?.memory != nil && bot.environment?.memory != "shared") {
                        HStack(spacing: MiloTheme.Space.two) {
                            if !botTriggers.isEmpty {
                                HStack(spacing: MiloTheme.Space.one + 2) {
                                    Circle()
                                        .fill(erroredTriggers > 0 ? MiloTheme.danger : activeTriggers > 0 ? MiloTheme.success : MiloTheme.muted)
                                        .frame(width: 7, height: 7)
                                    Text(erroredTriggers > 0
                                         ? "\(erroredTriggers) trigger error"
                                         : "\(activeTriggers)/\(botTriggers.count) \(botTriggers.count == 1 ? "trigger" : "triggers")")
                                        .font(MiloTheme.Text.meta)
                                        .foregroundStyle(erroredTriggers > 0 ? MiloTheme.danger : MiloTheme.muted)
                                }
                            }
                            if let profile = bot.environment?.browserProfile, !profile.isEmpty {
                                Text(profile)
                                    .font(MiloTheme.Text.meta)
                                    .foregroundStyle(MiloTheme.muted)
                                    .lineLimit(1)
                            }
                            if let google = bot.environment?.googleAccount, !google.isEmpty {
                                Text(google)
                                    .font(MiloTheme.Text.meta)
                                    .foregroundStyle(MiloTheme.muted)
                                    .lineLimit(1)
                            }
                            if let mem = bot.environment?.memory, mem != "shared" {
                                Text(mem == "private" ? "Private" : "Off")
                                    .font(MiloTheme.Text.meta)
                                    .foregroundStyle(MiloTheme.muted)
                            }
                        }
                    }
                }
            }
            .padding(MiloTheme.Space.four)
            .frame(maxWidth: .infinity, alignment: .leading)
            .miloGlassCard(radius: MiloTheme.Radius.xl, interactive: true)
            .contentShape(RoundedRectangle(cornerRadius: MiloTheme.Radius.xl))
        }
        .buttonStyle(PressableStyle())
        .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: MiloTheme.Radius.xl))
        .contextMenu {
            menuItem("Customize appearance", "slider.horizontal.3") {
                customizingBot = IdentifiableBotId(id: bot.id)
            }
            menuItem("Rename", "pencil") {
                renameDraft = bot.name
                renaming = bot
            }
            if isRunning, last?.stopRequestedAt == nil {
                Button(role: .destructive) {
                    Task { await stop(bot.id) }
                } label: {
                    Label("Stop bot", systemImage: "stop.fill")
                }
                .tint(Color(.systemRed))
            }
            Button(role: .destructive) {
                removingBot = bot
            } label: {
                Label("Remove", systemImage: "trash")
            }
            .disabled(busy || isRunning)
            .tint(Color(.systemRed))
        }
    }

    // MARK: - Bot Detail Page

    private func botDetailPage(_ bot: CrewBot) -> some View {
        let avatar = bot.resolvedAvatar
        let current = bot.latestAssignment
        let state = bot.currentState
        let isRunning = state == "running"
        let preset = MiloPaletteId.resolve(avatar.palette).preset
        let haloTone = Color.hex(preset.logoTop)

        let visibleRefreshError = (refreshErrorIsConnection && model.connectionLine != nil) ? nil : refreshError
        return ScrollView {
            VStack(alignment: .leading, spacing: MiloTheme.Space.six) {
                if let message = error ?? visibleRefreshError { HStack { MiloErrorPill(text: message); Button("Dismiss") { error = nil; refreshError = nil; refreshErrorIsConnection = false } } }

                // Character Profile Stage Card
                VStack(spacing: MiloTheme.Space.four) {
                    ZStack {
                        Circle()
                            .fill(haloTone.opacity(0.15))
                            .frame(width: 118, height: 118)
                        CrewBotAvatar(
                            avatar: avatar,
                            state: state,
                            size: 96,
                            animated: true
                        )
                    }
                    .padding(.top, MiloTheme.Space.one)

                    VStack(spacing: MiloTheme.Space.one + 2) {
                        Text(bot.name)
                            .font(MiloTheme.Text.title.weight(.bold))
                            .foregroundStyle(MiloTheme.foreground)
                            .multilineTextAlignment(.center)

                        if let handle = bot.handle, !handle.isEmpty {
                            Text("@\(handle)")
                                .font(MiloTheme.Text.small.monospaced())
                                .foregroundStyle(MiloTheme.muted)
                        }

                        if isRunning {
                            statusBadge(
                                current?.startedAt.map { "Working · \(RelativeTime.elapsed(Date().timeIntervalSince1970 * 1000 - $0))" } ?? "Working",
                                tone: MiloTheme.accent
                            )
                        } else {
                            if bot.isArchived {
                                statusBadge("Archived", tone: MiloTheme.muted)
                            }
                            Text(botSummaryLine(bot))
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.muted)
                                .multilineTextAlignment(.center)
                        }
                    }

                    if bot.isArchived {
                        Button {
                            Task { await keep(bot.id) }
                        } label: {
                            Label("Keep in Crew", systemImage: "pin.fill")
                                .font(MiloTheme.Text.small.weight(.semibold))
                                .foregroundStyle(MiloTheme.accentOn)
                                .frame(maxWidth: .infinity)
                                .frame(minHeight: 44)
                                .background(MiloTheme.accent, in: Capsule())
                        }
                        .buttonStyle(PressableStyle())
                        .disabled(busy)
                    } else {
                        Button {
                            onChatWithBot(bot.id)
                        } label: {
                            Label("Chat with bot", systemImage: "bubble.left.and.text.bubble.right.fill")
                                .font(MiloTheme.Text.small.weight(.semibold))
                                .foregroundStyle(MiloTheme.accentOn)
                                .frame(maxWidth: .infinity)
                                .frame(minHeight: 44)
                                .background(MiloTheme.accent, in: Capsule())
                        }
                        .buttonStyle(PressableStyle())
                        .disabled(busy)
                    }

                    HStack(spacing: MiloTheme.Space.two) {
                        profileActionPill("Profile", symbol: "doc.text") {
                            error = nil
                            profileNameDraft = bot.name
                            profileHandleDraft = bot.handle ?? ""
                            profileInstructionsDraft = bot.instructions ?? ""
                            editingProfileBot = bot
                        }
                        profileActionPill("Customize", symbol: "slider.horizontal.3") {
                            customizingBot = IdentifiableBotId(id: bot.id)
                        }
                    }
                    .padding(.top, MiloTheme.Space.one)
                }
                .padding(MiloTheme.Space.five)
                .frame(maxWidth: .infinity)
                .miloGlassCard(radius: MiloTheme.Radius.xl)
                .sensoryFeedback(.selection, trigger: avatar)

                VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                    Text("Permanent instructions")
                        .font(MiloTheme.Text.meta.weight(.semibold))
                        .foregroundStyle(MiloTheme.muted)
                    Text((bot.instructions?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
                         ? (bot.instructions ?? "")
                         : "No permanent instructions yet. Tap Profile to define role, perspective, and style.")
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.foreground2)
                }
                .padding(MiloTheme.Space.four)
                .frame(maxWidth: .infinity, alignment: .leading)
                .miloGlassCard(radius: MiloTheme.Radius.xl)

                botEnvironmentSection(bot)

                // Live Guidance & Stop Bar (when running)
                if let current, current.state == "running" {
                    VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                        if current.stopRequestedAt == nil {
                            Text("Guide \(bot.name)")
                                .font(MiloTheme.Text.meta.weight(.semibold))
                                .foregroundStyle(MiloTheme.muted)
                            HStack(spacing: MiloTheme.Space.two) {
                                TextField("Steer on its next step…", text: $guidanceDraft)
                                    .font(MiloTheme.Text.body)
                                    .foregroundStyle(MiloTheme.foreground)
                                    .padding(.horizontal, MiloTheme.Space.four)
                                    .padding(.vertical, MiloTheme.Space.three)
                                    .glassEffect(.regular.interactive(), in: Capsule())
                                Button {
                                    Task { await guide(bot.id) }
                                } label: {
                                    Image(systemName: "arrow.up")
                                        .font(.system(size: 15, weight: .bold))
                                        .foregroundStyle(MiloTheme.accentOn)
                                        .frame(width: 44, height: 44)
                                        .background(MiloTheme.accent, in: Circle())
                                }
                                .buttonStyle(PressableStyle())
                                .accessibilityLabel("Send guidance")
                                .disabled(busy || guidanceDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                            }
                        }
                        Button {
                            Task { await stop(bot.id) }
                        } label: {
                            Label(current.stopRequestedAt != nil ? "Stopping…" : "Stop bot", systemImage: "stop.fill")
                                .font(MiloTheme.Text.small.weight(.semibold))
                                .foregroundStyle(MiloTheme.danger)
                                .frame(maxWidth: .infinity)
                                .frame(minHeight: 44)
                                .glassEffect(.regular.interactive(), in: Capsule())
                        }
                        .buttonStyle(PressableStyle())
                        .disabled(busy || current.stopRequestedAt != nil)
                    }
                    .padding(MiloTheme.Space.four)
                    .miloGlassCard(radius: MiloTheme.Radius.xl)
                }

                botTriggersSection(bot)

                // Missions History
                VStack(alignment: .leading, spacing: MiloTheme.Space.four) {
                    HStack(alignment: .firstTextBaseline) {
                        Text(bot.assignments.count == 1 ? "Mission" : "Missions")
                            .font(MiloTheme.Text.title)
                            .foregroundStyle(MiloTheme.foreground)
                        if bot.assignments.count > 1 {
                            Spacer()
                            Text("\(bot.assignments.count)")
                                .font(MiloTheme.Text.small.weight(.medium))
                                .foregroundStyle(MiloTheme.muted)
                        }
                    }

                    if bot.assignments.isEmpty {
                        Text("No missions yet. Ask Milo to delegate a task to \(bot.name).")
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.muted)
                            .padding(MiloTheme.Space.five)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .miloGlassCard(radius: MiloTheme.Radius.xl)
                    } else {
                        LazyVStack(alignment: .leading, spacing: MiloTheme.Space.four) {
                            ForEach(bot.assignments.reversed()) { assignment in
                                assignmentCard(assignment)
                            }
                        }
                    }
                }
            }
            .padding(.horizontal, MiloTheme.margin)
            .padding(.top, MiloTheme.Space.four)
            .padding(.bottom, MiloTheme.Space.six)
            .frame(maxWidth: 620, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .miloWallpaperBackground()
        .navigationTitle(bot.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.visible, for: .navigationBar)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    menuItem("Customize appearance", "slider.horizontal.3") {
                        customizingBot = IdentifiableBotId(id: bot.id)
                    }
                    menuItem("Rename", "pencil") {
                        renameDraft = bot.name
                        renaming = bot
                    }
                    Button(role: .destructive) {
                        removingBot = bot
                    } label: {
                        Label("Remove", systemImage: "trash")
                    }
                    .disabled(busy || isRunning)
                    .tint(Color(.systemRed))
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(MiloTheme.foreground)
                        .frame(width: 32, height: 32)
                        .contentShape(Circle())
                }
                .tint(MiloTheme.foreground)
                .accessibilityLabel("Bot options")
            }
        }
    }

    private func profileActionPill(
        _ label: String,
        symbol: String,
        disabled: Bool = false,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: MiloTheme.Space.one + 2) {
                Image(systemName: symbol)
                    .font(.system(size: 12, weight: .semibold))
                Text(label)
                    .font(MiloTheme.Text.small.weight(.semibold))
                    .lineLimit(1)
            }
            .foregroundStyle(MiloTheme.foreground)
            .padding(.horizontal, MiloTheme.Space.three)
            .frame(maxWidth: .infinity, minHeight: 44)
            .glassEffect(.regular.interactive(), in: Capsule())
        }
        .buttonStyle(PressableStyle())
        .disabled(disabled)
        .opacity(disabled ? 0.5 : 1)
    }

    private func assignmentCard(_ assignment: CrewAssignment) -> some View {
        let tone = statusTone(assignment.state)
        let isExpanded = expandedMissions.contains(assignment.id)
        let canExpandMission = assignment.mission.count > 100 || assignment.mission.contains("\n")

        return VStack(alignment: .leading, spacing: MiloTheme.Space.four) {
            HStack(spacing: MiloTheme.Space.two) {
                HStack(spacing: MiloTheme.Space.one + 2) {
                    Circle().fill(tone).frame(width: 7, height: 7)
                    Text(assignmentTimingLabel(assignment))
                        .font(MiloTheme.Text.meta.weight(.semibold))
                        .foregroundStyle(assignment.state == "completed" ? MiloTheme.mutedStrong : tone)
                        .lineLimit(1)
                }

                Spacer(minLength: MiloTheme.Space.two)

                HStack(spacing: MiloTheme.Space.one + 2) {
                    if let provider = assignment.provider, !provider.isEmpty {
                        ProviderMark(id: provider, size: 13)
                    }
                    Text(shortModelName(assignment.model))
                        .font(MiloTheme.Text.meta.weight(.medium))
                        .foregroundStyle(MiloTheme.muted)
                        .lineLimit(1)
                }
                .padding(.horizontal, MiloTheme.Space.two + 2)
                .padding(.vertical, MiloTheme.Space.one)
                .background(MiloTheme.surfaceRaised, in: Capsule())
                .overlay(Capsule().stroke(MiloTheme.borderSoft, lineWidth: 1))
            }

            // Compact, collapsible Mission prompt box
            Button {
                guard canExpandMission else { return }
                withAnimation(.easeInOut(duration: 0.2)) {
                    if isExpanded {
                        expandedMissions.remove(assignment.id)
                    } else {
                        expandedMissions.insert(assignment.id)
                    }
                }
            } label: {
                VStack(alignment: .leading, spacing: MiloTheme.Space.one + 2) {
                    HStack(spacing: MiloTheme.Space.one) {
                        Text("MISSION")
                            .font(MiloTheme.Text.meta.weight(.semibold))
                            .tracking(0.8)
                            .foregroundStyle(MiloTheme.muted)
                        Spacer()
                        if canExpandMission {
                            Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundStyle(MiloTheme.muted)
                        }
                    }
                    Text(assignment.mission)
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.foreground2)
                        .lineLimit(isExpanded ? nil : 2)
                        .multilineTextAlignment(.leading)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(MiloTheme.Space.three)
                .background(MiloTheme.surfaceWarm.opacity(0.75), in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                .contentShape(RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
            }
            .buttonStyle(.plain)

            if let guidance = assignment.guidance, !guidance.isEmpty {
                VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                    ForEach(guidance) { item in
                        HStack(spacing: MiloTheme.Space.two) {
                            Image(systemName: "bubble.left.fill")
                                .font(.system(size: 11))
                                .foregroundStyle(MiloTheme.accent)
                            Text(item.text)
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.foreground2)
                            Spacer()
                            Text(item.appliedAt != nil ? "Applied" : assignment.state == "running" ? "Queued" : "Not applied")
                                .font(MiloTheme.Text.meta)
                                .foregroundStyle(MiloTheme.muted)
                        }
                        .padding(MiloTheme.Space.three)
                        .background(MiloTheme.surfaceRaised, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.sm))
                    }
                }
            }

            if let report = assignment.report, !report.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Prose(text: report, color: MiloTheme.foreground)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } else if assignment.state == "running" {
                HStack(spacing: MiloTheme.Space.two) {
                    ProgressView().controlSize(.small)
                    Text("Working on this mission…")
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.muted)
                }
            }
        }
        .padding(MiloTheme.Space.five)
        .frame(maxWidth: .infinity, alignment: .leading)
        .miloGlassCard(radius: MiloTheme.Radius.xl)
    }

    // MARK: - Formatting & Helpers

    private func previewLine(for assignment: CrewAssignment?) -> String {
        guard let assignment else { return "Ready for a mission" }
        if assignment.state != "running", let report = assignment.report {
            let cleaned = cleanSnippet(report)
            if !cleaned.isEmpty { return cleaned }
        }
        let mission = cleanSnippet(assignment.mission)
        return mission.isEmpty ? "Ready for a mission" : mission
    }

    private func cleanSnippet(_ raw: String) -> String {
        raw
            .components(separatedBy: .newlines)
            .map { line in
                line
                    .trimmingCharacters(in: .whitespaces)
                    .replacingOccurrences(of: #"^#{1,6}\s+"#, with: "", options: .regularExpression)
                    .replacingOccurrences(of: #"^[-*+]\s+"#, with: "", options: .regularExpression)
                    .replacingOccurrences(of: "**", with: "")
                    .replacingOccurrences(of: "`", with: "")
            }
            .filter { !$0.isEmpty }
            .joined(separator: " ")
    }

    private func botSummaryLine(_ bot: CrewBot) -> String {
        let count = bot.assignments.count
        let missions = "\(count) \(count == 1 ? "mission" : "missions")"
        if let at = bot.lastActivityAt {
            return "\(missions) · Active \(RelativeTime.when(at))"
        }
        return missions
    }

    private func assignmentTimingLabel(_ assignment: CrewAssignment) -> String {
        switch assignment.state {
        case "running":
            if let started = assignment.startedAt {
                return "Working · \(RelativeTime.elapsed(Date().timeIntervalSince1970 * 1000 - started))"
            }
            return "Working"
        case "completed":
            let anchor = assignment.finishedAt ?? assignment.startedAt
            let when = anchor.map(RelativeTime.when) ?? "Completed"
            if let started = assignment.startedAt, let finished = assignment.finishedAt, finished >= started {
                return "\(when) · \(RelativeTime.elapsed(finished - started))"
            }
            return when
        default:
            let label = assignment.state.capitalized
            if let anchor = assignment.finishedAt ?? assignment.startedAt {
                return "\(label) · \(RelativeTime.when(anchor))"
            }
            return label
        }
    }

    private func shortModelName(_ model: String) -> String {
        if let last = model.split(separator: "/").last {
            return String(last)
        }
        return model
    }

    private func missingPage(_ message: String) -> some View {
        VStack {
            Text(message)
                .font(MiloTheme.Text.body)
                .foregroundStyle(MiloTheme.muted)
                .padding(MiloTheme.Space.five)
                .miloGlassCard()
        }
        .padding(MiloTheme.margin)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .miloWallpaperBackground()
        .toolbar(.visible, for: .navigationBar)
    }

    private func statusTone(_ state: String) -> Color {
        switch state {
        case "running": return MiloTheme.accent
        case "completed", "active": return MiloTheme.success
        case "failed", "interrupted", "cancelled", "error": return MiloTheme.danger
        case "paused": return MiloTheme.warning
        default: return MiloTheme.muted
        }
    }

    private func statusBadge(_ label: String, tone: Color) -> some View {
        HStack(spacing: MiloTheme.Space.one + 2) {
            Circle().fill(tone).frame(width: 7, height: 7)
            Text(label.capitalized)
                .font(MiloTheme.Text.meta.weight(.semibold))
                .foregroundStyle(tone)
                .lineLimit(1)
        }
        .fixedSize(horizontal: true, vertical: false)
        .padding(.horizontal, MiloTheme.Space.two + 2)
        .padding(.vertical, MiloTheme.Space.one)
        .background(tone.opacity(0.14), in: Capsule())
    }

    // MARK: - API Actions

    @MainActor private func refresh() async {
        refreshGeneration += 1
        let mine = refreshGeneration
        do {
            async let nextBots = MiloApi.call("crew", ["includeArchived": true], account: account, as: [CrewBot].self)
            async let nextTriggers = MiloApi.call("bot-triggers", account: account, as: [BotTriggerView].self)
            async let nextOptions = MiloApi.call("crew-options", account: account, as: CrewEnvironmentOptions.self)
            let (fetchedBots, fetchedTriggers) = try await (nextBots, nextTriggers)
            guard mine == refreshGeneration else { return }
            bots = fetchedBots
            triggers = fetchedTriggers
            do {
                let fetchedOptions = try await nextOptions
                guard mine == refreshGeneration else { return }
                envOptions = fetchedOptions
                optionsError = nil
            } catch is CancellationError {
                return
            } catch {
                guard mine == refreshGeneration else { return }
                optionsError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            }
            refreshError = nil
            refreshErrorIsConnection = false
        } catch is CancellationError {
            return
        } catch {
            if mine == refreshGeneration {
                if model.consumeConnectionError(error) {
                    self.refreshError = nil
                    self.refreshErrorIsConnection = false
                } else {
                    self.refreshErrorIsConnection = AppModel.isConnectionError(error)
                    self.refreshError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
                }
            }
        }
        loading = false
    }

    @MainActor private func createBot() async -> CrewBot? {
        let name = newBotName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return nil }
        busy = true; defer { busy = false }
        do {
            var body: [String: Any] = ["name": name]
            let handle = newBotHandle.trimmingCharacters(in: .whitespacesAndNewlines)
            if !handle.isEmpty { body["handle"] = handle }
            let instructions = newBotInstructions.trimmingCharacters(in: .whitespacesAndNewlines)
            if !instructions.isEmpty { body["instructions"] = instructions }
            body["avatar"] = [
                "shape": newBotAvatar.shape,
                "eyes": newBotAvatar.eyes,
                "accessory": newBotAvatar.accessory,
                "palette": newBotAvatar.palette,
            ]
            let created = try await MiloApi.call("crew-create", body, account: account, as: CrewBot.self)
            refreshGeneration += 1
            bots.insert(created, at: 0)
            error = nil
            await model.refreshCrewBots()
            return created
        } catch {
            self.error = error.localizedDescription
            return nil
        }
    }

    @MainActor private func saveProfile(_ id: String) async -> Bool {
        let name = profileNameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty else { return false }
        busy = true; defer { busy = false }
        do {
            let body: [String: Any] = [
                "id": id,
                "name": name,
                "handle": profileHandleDraft.trimmingCharacters(in: .whitespacesAndNewlines),
                "instructions": profileInstructionsDraft.trimmingCharacters(in: .whitespacesAndNewlines),
            ]
            let updated = try await MiloApi.call("crew-update", body, account: account, as: CrewBot.self)
            refreshGeneration += 1
            bots = bots.map { $0.id == updated.id ? updated : $0 }
            error = nil
            await model.refreshCrewBots()
            return true
        } catch {
            self.error = error.localizedDescription
            return false
        }
    }

    @MainActor private func rename(_ id: String, name: String) async {
        busy = true; defer { busy = false }
        do {
            let updated = try await MiloApi.call("crew-rename", ["id": id, "name": name], account: account, as: CrewBot.self)
            refreshGeneration += 1
            bots = bots.map { $0.id == updated.id ? updated : $0 }
            error = nil
        } catch { self.error = error.localizedDescription }
    }

    @MainActor private func updateAvatar(_ id: String, field: String, value: String = "") async {
        busy = true; defer { busy = false }
        do {
            let updated: CrewBot
            if field == "shuffle" {
                updated = try await MiloApi.call("crew-avatar", ["id": id, "shuffle": true], account: account, as: CrewBot.self)
            } else {
                updated = try await MiloApi.call("crew-avatar", ["id": id, field: value], account: account, as: CrewBot.self)
            }
            refreshGeneration += 1
            bots = bots.map { $0.id == updated.id ? updated : $0 }
            error = nil
        } catch { self.error = error.localizedDescription }
    }

    @MainActor private func stop(_ id: String) async {
        busy = true; defer { busy = false }
        do { _ = try await MiloApi.call("crew-stop", ["id": id], account: account, as: MiloApi.Ack.self); await refresh() }
        catch { self.error = error.localizedDescription }
    }

    @MainActor private func guide(_ id: String) async {
        let text = guidanceDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        busy = true; defer { busy = false }
        do { _ = try await MiloApi.call("crew-guide", ["id": id, "text": text], account: account, as: MiloApi.Ack.self); guidanceDraft = ""; await refresh() }
        catch { self.error = error.localizedDescription }
    }

    @MainActor private func keep(_ id: String) async {
        busy = true; defer { busy = false }
        do {
            let updated = try await MiloApi.call("crew-keep", ["id": id], account: account, as: CrewBot.self)
            refreshGeneration += 1
            bots = bots.map { $0.id == updated.id ? updated : $0 }
            error = nil
            await model.refreshCrewBots()
        } catch { self.error = error.localizedDescription }
    }

    @MainActor private func saveEnvironment(_ id: String, patch: [String: Any]) async -> Bool {
        busy = true; defer { busy = false }
        do {
            let body: [String: Any] = [
                "id": id,
                "environment": patch,
            ]
            let updated = try await MiloApi.call("crew-update", body, account: account, as: CrewBot.self)
            refreshGeneration += 1
            bots = bots.map { $0.id == updated.id ? updated : $0 }
            error = nil
            await model.refreshCrewBots()
            return true
        } catch {
            self.error = error.localizedDescription
            return false
        }
    }

    @MainActor private func resetEnvironment(_ id: String) async -> Bool {
        busy = true; defer { busy = false }
        do {
            let body: [String: Any] = [
                "id": id,
                "environment": NSNull(),
            ]
            let updated = try await MiloApi.call("crew-update", body, account: account, as: CrewBot.self)
            refreshGeneration += 1
            bots = bots.map { $0.id == updated.id ? updated : $0 }
            error = nil
            await model.refreshCrewBots()
            return true
        } catch {
            self.error = error.localizedDescription
            return false
        }
    }

    @MainActor private func remove(_ id: String) async {
        busy = true; defer { busy = false }
        do {
            let result = try await MiloApi.call("crew-remove", ["id": id], account: account, as: CrewRemoveResult.self)
            refreshGeneration += 1
            bots.removeAll { $0.id == id }
            if activeBotPageId == id {
                activeBotPageId = nil
                if let externalPath, !externalPath.wrappedValue.isEmpty {
                    externalPath.wrappedValue.removeLast()
                } else if !localPath.isEmpty {
                    localPath.removeLast()
                }
            }
            error = nil
            if let retained = result.retainedBrowserProfile, !retained.isEmpty {
                notice = "Browser profile \"\(retained)\" was kept on disk."
            }
        } catch { self.error = error.localizedDescription }
    }

    // MARK: - Environment

    private func botEnvironmentSummary(_ env: BotEnvironment?) -> [(label: String, value: String)] {
        guard let env else { return [] }
        var items: [(String, String)] = []
        if env.provider != nil || env.model != nil {
            let modelText: String
            if let p = env.provider, let m = env.model {
                modelText = "\(p)/\(m)"
            } else {
                modelText = env.model ?? env.provider ?? ""
            }
            items.append(("Model", modelText))
        }
        if let effort = env.reasoningEffort {
            items.append(("Effort", effort))
        }
        if let profile = env.browserProfile {
            items.append(("Browser", profile))
        }
        if let google = env.googleAccount {
            let label = envOptions?.googleAccounts?.first(where: { $0.name == google })?.email ?? google
            items.append(("Google", label))
        }
        if let mem = env.memory, mem != "shared" {
            items.append(("Memory", mem == "private" ? "Private" : "Off"))
        }
        if let projectId = env.project {
            let name = envOptions?.projects.first(where: { $0.id == projectId })?.name ?? projectId
            items.append(("Folder", name))
        }
        if let tools = env.tools, tools.mode != "all" {
            let names = tools.names ?? []
            let prefix = tools.mode == "allow" ? "Allow" : "Deny"
            let value = names.count <= 2 && !names.isEmpty
                ? "\(prefix) \(names.joined(separator: ", "))"
                : "\(prefix) \(names.count)"
            items.append(("Tools", value))
        }
        if let mcp = env.mcpServers {
            items.append(("MCP", mcp.isEmpty ? "None" : mcp.joined(separator: ", ")))
        }
        if let skills = env.skills, skills.mode != "all" {
            let names = skills.names ?? []
            items.append(("Skills", skills.mode == "none" ? "None" : "\(names.count) selected"))
        }
        return items
    }

    private func botEnvironmentSection(_ bot: CrewBot) -> some View {
        let items = botEnvironmentSummary(bot.environment)
        return VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
            HStack(alignment: .center) {
                Text("Environment")
                    .font(MiloTheme.Text.meta.weight(.semibold))
                    .foregroundStyle(MiloTheme.muted)
                Spacer()
                Button {
                    error = nil
                    editingEnvBot = bot
                } label: {
                    Label("Edit", systemImage: "pencil")
                        .font(MiloTheme.Text.meta.weight(.semibold))
                        .foregroundStyle(MiloTheme.foreground)
                        .padding(.horizontal, MiloTheme.Space.three)
                        .frame(minHeight: 32)
                        .background(MiloTheme.surfaceWarm, in: Capsule())
                }
                .buttonStyle(PressableStyle())
                .disabled(busy)
            }

            if let optionsError {
                HStack(alignment: .center, spacing: MiloTheme.Space.two) {
                    Text(optionsError)
                        .font(MiloTheme.Text.meta)
                        .foregroundStyle(MiloTheme.danger)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: MiloTheme.Space.two)
                    Button("Retry") {
                        Task { await refresh() }
                    }
                    .font(MiloTheme.Text.meta.weight(.semibold))
                    .foregroundStyle(MiloTheme.foreground)
                    .padding(.horizontal, MiloTheme.Space.three)
                    .padding(.vertical, MiloTheme.Space.one + 1)
                    .background(MiloTheme.surfaceWarm, in: Capsule())
                    .buttonStyle(PressableStyle())
                }
            }

            if items.isEmpty {
                Text("Inherits Milo defaults.")
                    .font(MiloTheme.Text.small)
                    .foregroundStyle(MiloTheme.muted)
            } else {
                EnvFlowLayout(spacing: MiloTheme.Space.two) {
                    ForEach(Array(items.enumerated()), id: \.offset) { _, item in
                        HStack(spacing: MiloTheme.Space.one + 2) {
                            Text(item.label)
                                .font(MiloTheme.Text.meta)
                                .foregroundStyle(MiloTheme.muted)
                            Text(item.value)
                                .font(MiloTheme.Text.meta.weight(.semibold))
                                .foregroundStyle(MiloTheme.foreground)
                                .lineLimit(1)
                        }
                        .padding(.horizontal, MiloTheme.Space.three)
                        .padding(.vertical, MiloTheme.Space.one + 2)
                        .background(MiloTheme.surfaceWarm, in: Capsule())
                    }
                }
            }
        }
        .padding(MiloTheme.Space.four)
        .frame(maxWidth: .infinity, alignment: .leading)
        .miloGlassCard(radius: MiloTheme.Radius.xl)
    }

    // MARK: - Triggers

    @ViewBuilder
    private func botTriggersSection(_ bot: CrewBot) -> some View {
        let botTriggers = triggers.filter { $0.botId == bot.id }

        VStack(alignment: .leading, spacing: MiloTheme.Space.four) {
            Text(botTriggers.isEmpty ? "Triggers" : "Triggers · \(botTriggers.count)")
                .font(MiloTheme.Text.title)
                .foregroundStyle(MiloTheme.foreground)

            if botTriggers.isEmpty {
                Text("No triggers yet. Ask Milo to set one up for \(bot.name).")
                    .font(MiloTheme.Text.small)
                    .foregroundStyle(MiloTheme.muted)
                    .padding(MiloTheme.Space.five)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .miloGlassCard(radius: MiloTheme.Radius.xl)
            } else {
                LazyVStack(alignment: .leading, spacing: MiloTheme.Space.four) {
                    ForEach(botTriggers) { trigger in
                        triggerCard(trigger)
                    }
                }
            }
        }
    }

    private func triggerCard(_ trigger: BotTriggerView) -> some View {
        let tone = statusTone(trigger.status)
        let isExpanded = expandedTriggers.contains(trigger.id)
        let recentRuns = Array(trigger.runs.reversed().prefix(5))
        let timingLine: String? = {
            if let lastFired = trigger.state.lastFiredAt {
                return "Last fired \(RelativeTime.when(lastFired))"
            }
            if let nextCheck = trigger.state.nextCheckAt {
                return "Next check \(RelativeTime.when(nextCheck))"
            }
            if let lastChecked = trigger.state.lastCheckedAt {
                return "Checked \(RelativeTime.when(lastChecked))"
            }
            return nil
        }()

        return VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
            HStack(alignment: .firstTextBaseline, spacing: MiloTheme.Space.two) {
                Text(trigger.name)
                    .font(MiloTheme.Text.body.weight(.semibold))
                    .foregroundStyle(MiloTheme.foreground)
                    .lineLimit(2)
                Spacer(minLength: MiloTheme.Space.two)
                statusBadge(trigger.status, tone: tone)
            }

            VStack(alignment: .leading, spacing: MiloTheme.Space.one) {
                Text(trigger.sourceLabel)
                    .font(MiloTheme.Text.small)
                    .foregroundStyle(MiloTheme.foreground2)
                HStack(spacing: MiloTheme.Space.two) {
                    Text(trigger.targetLabel)
                    if let timingLine {
                        Text("·")
                        Text(timingLine)
                    }
                }
                .font(MiloTheme.Text.meta)
                .foregroundStyle(MiloTheme.muted)
            }

            if trigger.source.kind == "webhook", let path = trigger.source.path {
                Text("POST \(path)")
                    .font(.system(.caption, design: .monospaced))
                    .foregroundStyle(MiloTheme.mutedStrong)
                    .padding(.horizontal, MiloTheme.Space.three)
                    .padding(.vertical, MiloTheme.Space.two)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(MiloTheme.surfaceWarm.opacity(0.75), in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
            }

            if let prompt = trigger.prompt, !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                VStack(alignment: .leading, spacing: MiloTheme.Space.one) {
                    Text("PROMPT")
                        .font(MiloTheme.Text.meta.weight(.semibold))
                        .tracking(0.8)
                        .foregroundStyle(MiloTheme.muted)
                    Text(prompt)
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.foreground2)
                        .lineLimit(3)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(MiloTheme.Space.three)
                .background(MiloTheme.surfaceWarm.opacity(0.75), in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
            }

            if let pausedReason = trigger.state.autoPausedReason, !pausedReason.isEmpty {
                Label(pausedReason, systemImage: "exclamationmark.triangle")
                    .font(MiloTheme.Text.small)
                    .foregroundStyle(MiloTheme.danger)
            } else if let lastError = trigger.state.lastError, !lastError.isEmpty {
                Label(lastError, systemImage: "exclamationmark.triangle")
                    .font(MiloTheme.Text.small)
                    .foregroundStyle(MiloTheme.danger)
            }

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: MiloTheme.Space.two) {
                    Button {
                        Task { await controlTrigger(trigger.id, action: trigger.enabled ? "pause" : "resume") }
                    } label: {
                        Label(trigger.enabled ? "Pause" : "Resume", systemImage: trigger.enabled ? "pause.fill" : "play.fill")
                            .font(MiloTheme.Text.meta.weight(.semibold))
                            .foregroundStyle(MiloTheme.foreground)
                            .padding(.horizontal, MiloTheme.Space.three)
                            .frame(minHeight: 38)
                            .glassEffect(.regular.interactive(), in: Capsule())
                    }
                    .buttonStyle(PressableStyle())
                    .disabled(busy)

                    Button {
                        Task { await fireTrigger(trigger.id) }
                    } label: {
                        Label("Run now", systemImage: "bolt.fill")
                            .font(MiloTheme.Text.meta.weight(.semibold))
                            .foregroundStyle(MiloTheme.foreground)
                            .padding(.horizontal, MiloTheme.Space.three)
                            .frame(minHeight: 38)
                            .glassEffect(.regular.interactive(), in: Capsule())
                    }
                    .buttonStyle(PressableStyle())
                    .disabled(busy)

                    if !trigger.runs.isEmpty {
                        Button {
                            withAnimation(.easeInOut(duration: 0.2)) {
                                if isExpanded {
                                    expandedTriggers.remove(trigger.id)
                                } else {
                                    expandedTriggers.insert(trigger.id)
                                }
                            }
                        } label: {
                            Label(
                                "Runs (\(trigger.runs.count))",
                                systemImage: isExpanded ? "chevron.up" : "chevron.down"
                            )
                            .font(MiloTheme.Text.meta.weight(.semibold))
                            .foregroundStyle(MiloTheme.foreground)
                            .padding(.horizontal, MiloTheme.Space.three)
                            .frame(minHeight: 38)
                            .glassEffect(.regular.interactive(), in: Capsule())
                        }
                        .buttonStyle(PressableStyle())
                    }

                    Button {
                        removingTrigger = trigger
                    } label: {
                        Label("Remove", systemImage: "trash")
                            .font(MiloTheme.Text.meta.weight(.semibold))
                            .foregroundStyle(MiloTheme.danger)
                            .padding(.horizontal, MiloTheme.Space.three)
                            .frame(minHeight: 38)
                            .glassEffect(.regular.interactive(), in: Capsule())
                    }
                    .buttonStyle(PressableStyle())
                    .disabled(busy)
                }
            }

            if isExpanded && !recentRuns.isEmpty {
                VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                    ForEach(recentRuns) { run in
                        VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                            HStack(spacing: MiloTheme.Space.two) {
                                HStack(spacing: MiloTheme.Space.one + 2) {
                                    Circle().fill(statusTone(run.result)).frame(width: 7, height: 7)
                                    Text("\(run.result.capitalized) · \(RelativeTime.when(run.startedAt))")
                                        .font(MiloTheme.Text.meta.weight(.semibold))
                                        .foregroundStyle(run.result == "completed" ? MiloTheme.mutedStrong : statusTone(run.result))
                                }
                                Spacer()
                                if let sessionId = run.sessionId {
                                    Button {
                                        runName = trigger.name
                                        openRun = RoutineRun(id: sessionId, at: run.startedAt)
                                    } label: {
                                        Label("Open run", systemImage: "text.bubble")
                                            .font(MiloTheme.Text.meta.weight(.semibold))
                                            .foregroundStyle(MiloTheme.foreground)
                                            .padding(.horizontal, MiloTheme.Space.two + 2)
                                            .frame(minHeight: 32)
                                            .glassEffect(.regular.interactive(), in: Capsule())
                                    }
                                    .buttonStyle(PressableStyle())
                                }
                            }

                            if !run.eventSummary.isEmpty {
                                Text(run.eventSummary)
                                    .font(MiloTheme.Text.meta)
                                    .foregroundStyle(MiloTheme.muted)
                            }

                            if let report = run.report, !report.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                Prose(text: report, color: MiloTheme.foreground)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                            }

                            if let failure = run.failure, !failure.isEmpty {
                                Text(failure)
                                    .font(MiloTheme.Text.small)
                                    .foregroundStyle(MiloTheme.danger)
                            }

                            if let deliveryError = run.deliveryError, !deliveryError.isEmpty {
                                Text("Could not deliver: \(deliveryError)")
                                    .font(MiloTheme.Text.small)
                                    .foregroundStyle(MiloTheme.danger)
                            }
                        }
                        .padding(MiloTheme.Space.three)
                        .background(MiloTheme.surfaceRaised, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                    }
                }
            }
        }
        .padding(MiloTheme.Space.four)
        .miloGlassCard(radius: MiloTheme.Radius.xl)
    }

    @MainActor private func controlTrigger(_ id: String, action: String) async {
        busy = true; defer { busy = false }
        do {
            let updated = try await MiloApi.call("bot-trigger-control", ["id": id, "action": action], account: account, as: BotTriggerView.self)
            refreshGeneration += 1
            triggers = triggers.map { $0.id == updated.id ? updated : $0 }
            error = nil
        } catch { self.error = error.localizedDescription }
    }

    @MainActor private func fireTrigger(_ id: String) async {
        busy = true; defer { busy = false }
        do {
            _ = try await MiloApi.call("bot-trigger-fire", ["id": id], account: account, as: TriggerFireAck.self)
            error = nil
            await refresh()
        } catch { self.error = error.localizedDescription }
    }

    @MainActor private func removeTrigger(_ id: String) async {
        busy = true; defer { busy = false }
        do {
            _ = try await MiloApi.call("bot-trigger-remove", ["id": id], account: account, as: MiloApi.Ack.self)
            refreshGeneration += 1
            triggers.removeAll { $0.id == id }
            expandedTriggers.remove(id)
            error = nil
        } catch { self.error = error.localizedDescription }
    }
}

// MARK: - Bot Environment Editor Sheet

private struct EnvFlowLayout: Layout {
    var spacing: CGFloat = 8

    private func measuredSize(of view: LayoutSubview, maxWidth: CGFloat) -> CGSize {
        let proposal = maxWidth.isFinite ? ProposedViewSize(width: maxWidth, height: nil) : .unspecified
        let size = view.sizeThatFits(proposal)
        let width = maxWidth.isFinite ? min(size.width, maxWidth) : size.width
        return CGSize(width: width, height: size.height)
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0

        for view in subviews {
            let size = measuredSize(of: view, maxWidth: maxWidth)
            if x > 0 && x + size.width > maxWidth {
                x = 0
                y += rowHeight + spacing
                rowHeight = 0
            }
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
        return CGSize(width: maxWidth.isFinite ? maxWidth : x, height: y + rowHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let maxWidth = bounds.width.isFinite ? bounds.width : (proposal.width ?? .infinity)
        var x = bounds.minX
        var y = bounds.minY
        var rowHeight: CGFloat = 0

        for view in subviews {
            let size = measuredSize(of: view, maxWidth: maxWidth)
            if x > bounds.minX && x + size.width > bounds.maxX {
                x = bounds.minX
                y += rowHeight + spacing
                rowHeight = 0
            }
            view.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(width: size.width, height: size.height))
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
    }
}

private struct BotEnvironmentEditorSheet: View {
    let bot: CrewBot
    let options: CrewEnvironmentOptions?
    let optionsError: String?
    let busy: Bool
    let error: String?
    let onRetryOptions: () -> Void
    let onSave: ([String: Any]) -> Void
    let onReset: () -> Void

    @Environment(\.dismiss) private var dismiss
    private let initialEnvironment: BotEnvironment?
    @State private var provider: String
    @State private var model: String
    @State private var reasoningEffort: String
    @State private var browserProfile: String
    @State private var googleAccount: String
    @State private var memory: String
    @State private var project: String
    @State private var toolsMode: String
    @State private var toolNames: Set<String>
    @State private var toolFilter = ""
    @State private var mcpMode: String
    @State private var mcpNames: Set<String>
    @State private var skillsMode: String
    @State private var skillNames: Set<String>
    @State private var localError: String?

    init(
        bot: CrewBot,
        options: CrewEnvironmentOptions?,
        optionsError: String?,
        busy: Bool,
        error: String?,
        onRetryOptions: @escaping () -> Void,
        onSave: @escaping ([String: Any]) -> Void,
        onReset: @escaping () -> Void
    ) {
        self.bot = bot
        self.options = options
        self.optionsError = optionsError
        self.busy = busy
        self.error = error
        self.onRetryOptions = onRetryOptions
        self.onSave = onSave
        self.onReset = onReset

        let env = bot.environment
        self.initialEnvironment = env
        _provider = State(initialValue: env?.provider ?? "")
        _model = State(initialValue: env?.model ?? "")
        _reasoningEffort = State(initialValue: env?.reasoningEffort ?? "")
        _browserProfile = State(initialValue: env?.browserProfile ?? "")
        _googleAccount = State(initialValue: env?.googleAccount ?? "")
        _memory = State(initialValue: env?.memory ?? "shared")
        _project = State(initialValue: env?.project ?? "")
        _toolsMode = State(initialValue: env?.tools?.mode ?? "all")
        _toolNames = State(initialValue: Set(env?.tools?.names ?? []))
        if let mcp = env?.mcpServers {
            _mcpMode = State(initialValue: mcp.isEmpty ? "none" : "only")
            _mcpNames = State(initialValue: Set(mcp))
        } else {
            _mcpMode = State(initialValue: "all")
            _mcpNames = State(initialValue: [])
        }
        _skillsMode = State(initialValue: env?.skills?.mode ?? "all")
        _skillNames = State(initialValue: Set(env?.skills?.names ?? []))
    }

    private var allTools: [String] {
        var seen = Set<String>()
        var out: [String] = []
        for name in (options?.tools ?? []) + Array(toolNames).sorted() where !name.isEmpty && seen.insert(name).inserted {
            out.append(name)
        }
        return out
    }

    private var visibleTools: [String] {
        let needle = toolFilter.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !needle.isEmpty else { return allTools }
        return allTools.filter { $0.lowercased().contains(needle) }
    }

    private var allMcpServers: [String] {
        var seen = Set<String>()
        var out: [String] = []
        for name in (options?.mcpServers ?? []) + Array(mcpNames).sorted() where !name.isEmpty && seen.insert(name).inserted {
            out.append(name)
        }
        return out
    }

    private var allSkills: [String] {
        var seen = Set<String>()
        var out: [String] = []
        for name in (options?.skills ?? []) + Array(skillNames).sorted() where !name.isEmpty && seen.insert(name).inserted {
            out.append(name)
        }
        return out
    }

    private func normalizedList(_ names: [String]) -> [String] {
        Array(Set(names.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })).sorted()
    }

    private func computePatch() -> [String: Any] {
        let initial = initialEnvironment
        let p = provider.trimmingCharacters(in: .whitespacesAndNewlines)
        let m = model.trimmingCharacters(in: .whitespacesAndNewlines)
        let initP = initial?.provider ?? ""
        let initM = initial?.model ?? ""

        var patch: [String: Any] = [:]
        if p != initP {
            patch["provider"] = p.isEmpty ? NSNull() : p
        }
        if m != initM {
            patch["model"] = m.isEmpty ? NSNull() : m
        }
        if (patch["provider"] != nil || patch["model"] != nil) && !p.isEmpty && !m.isEmpty {
            if patch["provider"] != nil && patch["model"] == nil && initM.isEmpty {
                patch["model"] = m
            }
            if patch["model"] != nil && patch["provider"] == nil && initP.isEmpty {
                patch["provider"] = p
            }
        }

        let effort = reasoningEffort.trimmingCharacters(in: .whitespacesAndNewlines)
        if effort != (initial?.reasoningEffort ?? "") {
            patch["reasoningEffort"] = effort.isEmpty ? NSNull() : effort
        }

        let profile = browserProfile.trimmingCharacters(in: .whitespacesAndNewlines)
        if profile != (initial?.browserProfile ?? "") {
            patch["browserProfile"] = profile.isEmpty ? NSNull() : profile
        }

        let google = googleAccount.trimmingCharacters(in: .whitespacesAndNewlines)
        if google != (initial?.googleAccount ?? "") {
            patch["googleAccount"] = google.isEmpty ? NSNull() : google
        }

        let initMemory = initial?.memory ?? "shared"
        if memory != initMemory {
            patch["memory"] = memory == "shared" ? NSNull() : memory
        }

        let proj = project.trimmingCharacters(in: .whitespacesAndNewlines)
        if proj != (initial?.project ?? "") {
            patch["project"] = proj.isEmpty ? NSNull() : proj
        }

        let initToolsMode = initial?.tools?.mode ?? "all"
        let initToolNames = (initial?.tools != nil && initToolsMode != "all") ? normalizedList(initial?.tools?.names ?? []) : []
        let draftToolNames = toolsMode == "all" ? [] : normalizedList(Array(toolNames))
        if toolsMode != initToolsMode || draftToolNames != initToolNames {
            if toolsMode == "all" {
                patch["tools"] = NSNull()
            } else {
                patch["tools"] = ["mode": toolsMode, "names": draftToolNames]
            }
        }

        let initMcpMode: String
        let initMcpNames: [String]
        if let initMcp = initial?.mcpServers {
            initMcpMode = initMcp.isEmpty ? "none" : "only"
            initMcpNames = normalizedList(initMcp)
        } else {
            initMcpMode = "all"
            initMcpNames = []
        }
        let draftMcpNames = mcpMode == "only" ? normalizedList(Array(mcpNames)) : []
        if mcpMode != initMcpMode || draftMcpNames != initMcpNames {
            if mcpMode == "all" {
                patch["mcpServers"] = NSNull()
            } else if mcpMode == "none" {
                patch["mcpServers"] = [String]()
            } else {
                patch["mcpServers"] = draftMcpNames
            }
        }

        let initSkillsMode = initial?.skills?.mode ?? "all"
        let initSkillNames = initSkillsMode == "only" ? normalizedList(initial?.skills?.names ?? []) : []
        let draftSkillNames = skillsMode == "only" ? normalizedList(Array(skillNames)) : []
        if skillsMode != initSkillsMode || draftSkillNames != initSkillNames {
            if skillsMode == "all" {
                patch["skills"] = NSNull()
            } else if skillsMode == "none" {
                patch["skills"] = ["mode": "none"]
            } else {
                patch["skills"] = ["mode": "only", "names": draftSkillNames]
            }
        }

        return patch
    }

    private func buildPatch() -> [String: Any]? {
        let p = provider.trimmingCharacters(in: .whitespacesAndNewlines)
        let m = model.trimmingCharacters(in: .whitespacesAndNewlines)
        if !p.isEmpty && m.isEmpty {
            localError = "Enter a model id for the selected provider."
            return nil
        }
        localError = nil
        return computePatch()
    }

    private func envChip(_ label: String, selected: Bool, monospaced: Bool = false, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(label)
                .font(monospaced ? MiloTheme.Text.meta.monospaced().weight(selected ? .semibold : .regular) : MiloTheme.Text.meta.weight(selected ? .semibold : .medium))
                .foregroundStyle(selected ? MiloTheme.accent : MiloTheme.foreground)
                .padding(.horizontal, MiloTheme.Space.three)
                .padding(.vertical, MiloTheme.Space.two)
                .background(MiloTheme.surfaceWarm, in: Capsule())
        }
        .buttonStyle(PressableStyle())
    }

    var body: some View {
        let efforts = options?.reasoningEfforts ?? ["low", "medium", "high"]
        let memoryModes = options?.memoryModes ?? ["shared", "private", "off"]
        let showMcp = !allMcpServers.isEmpty || bot.environment?.mcpServers != nil

        ScrollView {
            VStack(alignment: .leading, spacing: MiloTheme.Space.five) {
                HStack(alignment: .top, spacing: MiloTheme.Space.three) {
                    VStack(alignment: .leading, spacing: MiloTheme.Space.one) {
                        Text("Environment")
                            .font(MiloTheme.Text.title)
                            .foregroundStyle(MiloTheme.foreground)
                        Text("Overrides for \(bot.name). Empty fields inherit Milo defaults.")
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.muted)
                    }
                    Spacer()
                    MiloIconButton(systemName: "xmark", size: 15, span: 36, glass: true, action: { dismiss() })
                        .accessibilityLabel("Close")
                }

                if let msg = localError ?? error {
                    MiloErrorPill(text: msg)
                }

                if let optionsError {
                    HStack(alignment: .center, spacing: MiloTheme.Space.two) {
                        Text(optionsError)
                            .font(MiloTheme.Text.meta)
                            .foregroundStyle(MiloTheme.danger)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: MiloTheme.Space.two)
                        Button("Retry", action: onRetryOptions)
                            .font(MiloTheme.Text.meta.weight(.semibold))
                            .foregroundStyle(MiloTheme.foreground)
                            .padding(.horizontal, MiloTheme.Space.three)
                            .padding(.vertical, MiloTheme.Space.one + 1)
                            .background(MiloTheme.surfaceWarm, in: Capsule())
                            .buttonStyle(PressableStyle())
                    }
                    .padding(MiloTheme.Space.three)
                    .background(MiloTheme.surface, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                }

                VStack(alignment: .leading, spacing: MiloTheme.Space.four) {
                    VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                        Text("Provider")
                            .font(MiloTheme.Text.meta.weight(.semibold))
                            .foregroundStyle(MiloTheme.muted)
                        Picker("Provider", selection: $provider) {
                            Text("Default").tag("")
                            ForEach(options?.providers ?? []) { item in
                                Text(item.configured ? item.name : "\(item.name) (unconfigured)").tag(item.id)
                            }
                            if !provider.isEmpty && !(options?.providers.contains(where: { $0.id == provider }) ?? false) {
                                Text(provider).tag(provider)
                            }
                        }
                        .pickerStyle(.menu)
                        .padding(.horizontal, MiloTheme.Space.three)
                        .padding(.vertical, MiloTheme.Space.two)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(MiloTheme.surfaceWarm, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                    }

                    VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                        Text("Model")
                            .font(MiloTheme.Text.meta.weight(.semibold))
                            .foregroundStyle(MiloTheme.muted)
                        TextField(provider.isEmpty ? "Default model" : "Required for selected provider", text: $model)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .font(MiloTheme.Text.body)
                            .foregroundStyle(MiloTheme.foreground)
                            .padding(.horizontal, MiloTheme.Space.four)
                            .padding(.vertical, MiloTheme.Space.three)
                            .background(MiloTheme.surfaceWarm, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                    }

                    HStack(spacing: MiloTheme.Space.three) {
                        VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                            Text("Reasoning effort")
                                .font(MiloTheme.Text.meta.weight(.semibold))
                                .foregroundStyle(MiloTheme.muted)
                            Picker("Effort", selection: $reasoningEffort) {
                                Text("Default").tag("")
                                ForEach(efforts, id: \.self) { effort in
                                    Text(effort.capitalized).tag(effort)
                                }
                            }
                            .pickerStyle(.menu)
                            .padding(.horizontal, MiloTheme.Space.three)
                            .padding(.vertical, MiloTheme.Space.two)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(MiloTheme.surfaceWarm, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                        }

                        VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                            Text("Folder")
                                .font(MiloTheme.Text.meta.weight(.semibold))
                                .foregroundStyle(MiloTheme.muted)
                            Picker("Folder", selection: $project) {
                                Text("Default").tag("")
                                ForEach(options?.projects ?? []) { proj in
                                    let unavailable = proj.error != nil
                                    let label = unavailable ? "\(proj.name) (unavailable)" : proj.name
                                    Text(label)
                                        .tag(proj.id)
                                        .disabled(unavailable && proj.id != initialEnvironment?.project)
                                }
                                if !project.isEmpty && !(options?.projects.contains(where: { $0.id == project }) ?? false) {
                                    Text(project).tag(project)
                                }
                            }
                            .pickerStyle(.menu)
                            .padding(.horizontal, MiloTheme.Space.three)
                            .padding(.vertical, MiloTheme.Space.two)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(MiloTheme.surfaceWarm, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                        }
                    }

                    VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                        Text("Browser profile")
                            .font(MiloTheme.Text.meta.weight(.semibold))
                            .foregroundStyle(MiloTheme.muted)
                        TextField("e.g. ml-store-1", text: $browserProfile)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .font(MiloTheme.Text.body.monospaced())
                            .foregroundStyle(MiloTheme.foreground)
                            .padding(.horizontal, MiloTheme.Space.four)
                            .padding(.vertical, MiloTheme.Space.three)
                            .background(MiloTheme.surfaceWarm, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                        if let profiles = options?.browserProfiles, !profiles.isEmpty {
                            EnvFlowLayout(spacing: MiloTheme.Space.two) {
                                ForEach(profiles, id: \.self) { profile in
                                    let selected = browserProfile.trimmingCharacters(in: .whitespacesAndNewlines) == profile
                                    envChip(profile, selected: selected, monospaced: true) {
                                        browserProfile = selected ? "" : profile
                                    }
                                }
                            }
                        }
                    }

                    VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                        Text("Google account")
                            .font(MiloTheme.Text.meta.weight(.semibold))
                            .foregroundStyle(MiloTheme.muted)
                        EnvFlowLayout(spacing: MiloTheme.Space.two) {
                            envChip("Default", selected: googleAccount.isEmpty) {
                                googleAccount = ""
                            }
                            ForEach(options?.googleAccounts ?? []) { account in
                                let label = account.email.map { "\(account.name) (\($0))" } ?? account.name
                                envChip(label, selected: googleAccount == account.name) {
                                    googleAccount = googleAccount == account.name ? "" : account.name
                                }
                            }
                            if !googleAccount.isEmpty && !(options?.googleAccounts ?? []).contains(where: { $0.name == googleAccount }) {
                                envChip("\(googleAccount) (not connected)", selected: true) {
                                    googleAccount = ""
                                }
                            }
                        }
                    }

                    VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                        Text("Memory")
                            .font(MiloTheme.Text.meta.weight(.semibold))
                            .foregroundStyle(MiloTheme.muted)
                        EnvFlowLayout(spacing: MiloTheme.Space.two) {
                            ForEach(memoryModes, id: \.self) { mode in
                                let label = mode == "private" ? "Private" : mode == "off" ? "Off" : "Shared"
                                envChip(label, selected: memory == mode) {
                                    memory = mode
                                }
                            }
                        }
                    }
                }
                .padding(MiloTheme.Space.four)
                .miloGlassCard(radius: MiloTheme.Radius.xl)

                VStack(alignment: .leading, spacing: MiloTheme.Space.four) {
                    VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                        Text("Tools")
                            .font(MiloTheme.Text.meta.weight(.semibold))
                            .foregroundStyle(MiloTheme.muted)
                        EnvFlowLayout(spacing: MiloTheme.Space.two) {
                            envChip("All", selected: toolsMode == "all") { toolsMode = "all" }
                            envChip("Allow only", selected: toolsMode == "allow") { toolsMode = "allow" }
                            envChip("Deny", selected: toolsMode == "deny") { toolsMode = "deny" }
                        }
                        if toolsMode != "all" {
                            TextField("Filter tools…", text: $toolFilter)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .font(MiloTheme.Text.small)
                                .padding(.horizontal, MiloTheme.Space.three)
                                .padding(.vertical, MiloTheme.Space.two)
                                .background(MiloTheme.surfaceWarm, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                            if visibleTools.isEmpty {
                                Text(allTools.isEmpty ? "No tools listed." : "No tools match.")
                                    .font(MiloTheme.Text.meta)
                                    .foregroundStyle(MiloTheme.muted)
                            } else {
                                EnvFlowLayout(spacing: MiloTheme.Space.two) {
                                    ForEach(visibleTools, id: \.self) { tool in
                                        let selected = toolNames.contains(tool)
                                        envChip(tool, selected: selected, monospaced: true) {
                                            if selected { toolNames.remove(tool) } else { toolNames.insert(tool) }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    if showMcp {
                        VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                            Text("MCP servers")
                                .font(MiloTheme.Text.meta.weight(.semibold))
                                .foregroundStyle(MiloTheme.muted)
                            EnvFlowLayout(spacing: MiloTheme.Space.two) {
                                envChip("All", selected: mcpMode == "all") { mcpMode = "all" }
                                envChip("Selected", selected: mcpMode == "only") { mcpMode = "only" }
                                envChip("None", selected: mcpMode == "none") { mcpMode = "none" }
                            }
                            if mcpMode == "only" {
                                if allMcpServers.isEmpty {
                                    Text("No MCP servers configured.")
                                        .font(MiloTheme.Text.meta)
                                        .foregroundStyle(MiloTheme.muted)
                                } else {
                                    EnvFlowLayout(spacing: MiloTheme.Space.two) {
                                        ForEach(allMcpServers, id: \.self) { server in
                                            let selected = mcpNames.contains(server)
                                            envChip(server, selected: selected, monospaced: true) {
                                                if selected { mcpNames.remove(server) } else { mcpNames.insert(server) }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                        Text("Skills")
                            .font(MiloTheme.Text.meta.weight(.semibold))
                            .foregroundStyle(MiloTheme.muted)
                        EnvFlowLayout(spacing: MiloTheme.Space.two) {
                            envChip("All", selected: skillsMode == "all") { skillsMode = "all" }
                            envChip("Selected", selected: skillsMode == "only") { skillsMode = "only" }
                            envChip("None", selected: skillsMode == "none") { skillsMode = "none" }
                        }
                        if skillsMode == "only" {
                            if allSkills.isEmpty {
                                Text("No skills installed.")
                                    .font(MiloTheme.Text.meta)
                                    .foregroundStyle(MiloTheme.muted)
                            } else {
                                EnvFlowLayout(spacing: MiloTheme.Space.two) {
                                    ForEach(allSkills, id: \.self) { skill in
                                        let selected = skillNames.contains(skill)
                                        envChip(skill, selected: selected, monospaced: true) {
                                            if selected { skillNames.remove(skill) } else { skillNames.insert(skill) }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                .padding(MiloTheme.Space.four)
                .miloGlassCard(radius: MiloTheme.Radius.xl)
            }
            .padding(.horizontal, MiloTheme.margin)
            .padding(.top, MiloTheme.Space.six)
            .padding(.bottom, MiloTheme.Space.six)
            .frame(maxWidth: 620)
            .frame(maxWidth: .infinity)
        }
        .scrollDismissesKeyboard(.interactively)
        .miloWallpaperBackground()
        .safeAreaInset(edge: .bottom, spacing: 0) {
            let hasChanges = !computePatch().isEmpty
            VStack(spacing: MiloTheme.Space.two) {
                MiloWideButton(
                    title: busy ? "Saving…" : "Save environment",
                    systemImage: nil,
                    primary: true,
                    busy: busy
                ) {
                    if let patch = buildPatch() {
                        if patch.isEmpty {
                            dismiss()
                        } else {
                            onSave(patch)
                        }
                    }
                }
                .disabled(busy || !hasChanges)

                if bot.environment != nil {
                    MiloWideButton(
                        title: "Reset to defaults",
                        systemImage: nil,
                        primary: false,
                        busy: false,
                        action: onReset
                    )
                    .disabled(busy)
                }
            }
            .padding(.horizontal, MiloTheme.margin)
            .padding(.top, MiloTheme.Space.two)
            .padding(.bottom, MiloTheme.Space.two)
        }
        .presentationDetents([.fraction(0.9), .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(MiloTheme.background)
    }
}

// MARK: - Bot Appearance Studio Sheet

private struct BotAppearanceSheet: View {
    let bot: CrewBot
    let busy: Bool
    let onShuffle: () -> Void
    let onSelect: (String, String) -> Void

    @Environment(\.dismiss) private var dismiss

    private var avatar: CrewAvatarModel { bot.resolvedAvatar }

    var body: some View {
        let preset = MiloPaletteId.resolve(avatar.palette).preset
        let haloTone = Color.hex(preset.logoTop)

        DetailSheet {
            VStack(alignment: .leading, spacing: MiloTheme.Space.five) {
                HStack(alignment: .top, spacing: MiloTheme.Space.three) {
                    VStack(alignment: .leading, spacing: MiloTheme.Space.one) {
                        Text("Appearance")
                            .font(MiloTheme.Text.title)
                            .foregroundStyle(MiloTheme.foreground)
                        Text(avatar.traitSummary)
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.muted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer(minLength: MiloTheme.Space.two)
                    MiloIconButton(
                        systemName: "shuffle",
                        size: 15,
                        span: 44,
                        glass: true,
                        disabled: busy,
                        action: onShuffle
                    )
                    .accessibilityLabel("Shuffle avatar")
                    MiloIconButton(
                        systemName: "xmark",
                        size: 15,
                        span: 44,
                        glass: true,
                        action: { dismiss() }
                    )
                    .accessibilityLabel("Close")
                }

                // Live Animated Preview Stage
                VStack(spacing: MiloTheme.Space.two) {
                    ZStack {
                        Circle()
                            .fill(haloTone.opacity(0.16))
                            .frame(width: 124, height: 124)
                        CrewBotAvatar(avatar: avatar, size: 100, animated: true)
                    }
                    Text(bot.name)
                        .font(MiloTheme.Text.body.weight(.semibold))
                        .foregroundStyle(MiloTheme.foreground)
                }
                .padding(.vertical, MiloTheme.Space.four)
                .frame(maxWidth: .infinity)
                .background(MiloTheme.surface, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.xl))

                // Palette Swatches
                VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                    Text("Color")
                        .font(MiloTheme.Text.meta.weight(.semibold))
                        .foregroundStyle(MiloTheme.muted)
                    LazyVGrid(
                        columns: [GridItem(.adaptive(minimum: 44), spacing: MiloTheme.Space.two)],
                        spacing: MiloTheme.Space.two
                    ) {
                        ForEach(CrewAvatarModel.palettes, id: \.self) { paletteId in
                            let itemPreset = MiloPaletteId.resolve(paletteId).preset
                            let selected = avatar.palette == paletteId
                            Button {
                                onSelect("palette", paletteId)
                            } label: {
                                ZStack {
                                    Circle()
                                        .fill(
                                            LinearGradient(
                                                colors: [Color.hex(itemPreset.logoTop), Color.hex(itemPreset.logoBottom)],
                                                startPoint: .topLeading,
                                                endPoint: .bottomTrailing
                                            )
                                        )
                                        .frame(width: 36, height: 36)
                                    if selected {
                                        Image(systemName: "checkmark")
                                            .font(.system(size: 13, weight: .bold))
                                            .foregroundStyle(.white)
                                    }
                                }
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, MiloTheme.Space.one + 2)
                                .background(
                                    selected ? MiloTheme.surfaceRaised : Color.clear,
                                    in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md)
                                )
                            }
                            .frame(minHeight: 44)
                            .buttonStyle(PressableStyle())
                            .disabled(busy)
                            .accessibilityLabel(itemPreset.label)
                            .accessibilityAddTraits(selected ? .isSelected : [])
                        }
                    }
                }

                // Shape Grid (8 shapes, 4 columns)
                traitGrid(
                    title: "Shape",
                    columns: 4,
                    items: CrewAvatarModel.shapes,
                    selected: avatar.shape,
                    preview: { avatar.with(shape: $0) },
                    label: { $0.capitalized },
                    onSelect: { onSelect("shape", $0) }
                )

                // Eyes Grid (6 styles, 3 columns)
                traitGrid(
                    title: "Eyes",
                    columns: 3,
                    items: CrewAvatarModel.eyesList,
                    selected: avatar.eyes,
                    preview: { avatar.with(eyes: $0) },
                    label: { $0.capitalized },
                    onSelect: { onSelect("eyes", $0) }
                )

                // Accessory Grid (6 accessories, 3 columns)
                traitGrid(
                    title: "Accessory",
                    columns: 3,
                    items: CrewAvatarModel.accessories,
                    selected: avatar.accessory,
                    preview: { avatar.with(accessory: $0) },
                    label: { $0 == "none" ? "None" : $0.capitalized },
                    onSelect: { onSelect("accessory", $0) }
                )
            }
        }
        .sensoryFeedback(.selection, trigger: avatar)
    }

    private func traitGrid(
        title: String,
        columns: Int,
        items: [String],
        selected: String,
        preview: @escaping (String) -> CrewAvatarModel,
        label: @escaping (String) -> String,
        onSelect: @escaping (String) -> Void
    ) -> some View {
        VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
            Text(title)
                .font(MiloTheme.Text.meta.weight(.semibold))
                .foregroundStyle(MiloTheme.muted)
            LazyVGrid(
                columns: Array(repeating: GridItem(.flexible(), spacing: MiloTheme.Space.two), count: columns),
                spacing: MiloTheme.Space.two
            ) {
                ForEach(items, id: \.self) { item in
                    let isSelected = item == selected
                    Button {
                        onSelect(item)
                    } label: {
                        VStack(spacing: MiloTheme.Space.one + 2) {
                            CrewBotAvatar(avatar: preview(item), size: 42)
                            Text(label(item))
                                .font(MiloTheme.Text.meta.weight(isSelected ? .semibold : .medium))
                                .foregroundStyle(isSelected ? MiloTheme.accent : MiloTheme.foreground2)
                                .multilineTextAlignment(.center)
                                .minimumScaleFactor(0.85)
                        }
                        .padding(.vertical, MiloTheme.Space.three)
                        .padding(.horizontal, MiloTheme.Space.two)
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .background(
                            isSelected ? MiloTheme.surfaceRaised : MiloTheme.surface,
                            in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md)
                        )
                    }
                    .buttonStyle(PressableStyle())
                    .disabled(busy)
                    .accessibilityAddTraits(isSelected ? .isSelected : [])
                }
            }
        }
    }
}

// MARK: - Bot Form Sheet

private struct BotRoleStarter: Identifiable {
    let name: String
    let icon: String
    let summary: String
    let instructions: String

    var id: String { name }

    static let all: [BotRoleStarter] = [
        BotRoleStarter(
            name: "Researcher",
            icon: "magnifyingglass",
            summary: "Verify sources, compare options, and report concisely.",
            instructions: "Verify facts against primary sources or files before concluding. Compare trade-offs clearly and keep reports concise with concrete findings."
        ),
        BotRoleStarter(
            name: "Code reviewer",
            icon: "checkmark.shield",
            summary: "Inspect changes for edge cases and missing tests.",
            instructions: "Review diffs for correctness, edge cases, regressions, and missing tests. Report concrete issues first with exact file references."
        ),
        BotRoleStarter(
            name: "Planner",
            icon: "list.bullet.clipboard",
            summary: "Break goals into steps, risks, and next actions.",
            instructions: "Turn open-ended goals into ordered, actionable steps. Surface dependencies, open questions, and risks before execution."
        ),
    ]
}

private struct BotFormSheet: View {
    let title: String
    let subtitle: String
    let submitLabel: String
    let submitSymbol: String?
    let avatar: CrewAvatarModel
    let onShuffle: (() -> Void)?
    let showStarters: Bool
    @Binding var name: String
    @Binding var handle: String
    @Binding var instructions: String
    let busy: Bool
    let error: String?
    let onSubmit: () -> Void

    @Environment(\.dismiss) private var dismiss
    private enum Field: Hashable { case name, handle, instructions }
    @FocusState private var focused: Field?

    private var trimmedName: String {
        name.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private var previewHandle: String {
        let cleaned = handle
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "^@+", with: "", options: .regularExpression)
            .lowercased()
        if !cleaned.isEmpty { return "@\(cleaned)" }
        let slug = trimmedName
            .folding(options: .diacriticInsensitive, locale: .current)
            .lowercased()
            .replacingOccurrences(of: "[^a-z0-9_-]+", with: "-", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "-_"))
        return slug.isEmpty ? "@bot" : "@\(slug)"
    }

    private var canSubmit: Bool {
        !busy && !trimmedName.isEmpty
    }

    var body: some View {
        let haloTone = Color.hex(MiloPaletteId.resolve(avatar.palette).preset.logoTop)

        ScrollView {
            VStack(alignment: .leading, spacing: MiloTheme.Space.five) {
                HStack(alignment: .top, spacing: MiloTheme.Space.three) {
                    VStack(alignment: .leading, spacing: MiloTheme.Space.one) {
                        Text(title)
                            .font(MiloTheme.Text.title)
                            .foregroundStyle(MiloTheme.foreground)
                        Text(subtitle)
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.muted)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer(minLength: MiloTheme.Space.two)
                    MiloIconButton(
                        systemName: "xmark",
                        size: 15,
                        span: 36,
                        glass: true,
                        action: { dismiss() }
                    )
                    .accessibilityLabel("Close")
                }

                if let error {
                    MiloErrorPill(text: error)
                }

                // Live avatar & identity card
                VStack(alignment: .leading, spacing: MiloTheme.Space.four) {
                    HStack(spacing: MiloTheme.Space.three) {
                        ZStack {
                            Circle()
                                .fill(haloTone.opacity(0.16))
                                .frame(width: 64, height: 64)
                            CrewBotAvatar(avatar: avatar, size: 52, animated: true)
                        }

                        VStack(alignment: .leading, spacing: 2) {
                            Text(trimmedName.isEmpty ? "New teammate" : trimmedName)
                                .font(MiloTheme.Text.body.weight(.semibold))
                                .foregroundStyle(trimmedName.isEmpty ? MiloTheme.muted : MiloTheme.foreground)
                                .lineLimit(1)
                            Text(previewHandle)
                                .font(MiloTheme.Text.small.monospaced())
                                .foregroundStyle(MiloTheme.muted)
                                .lineLimit(1)
                        }

                        if let onShuffle {
                            Spacer(minLength: MiloTheme.Space.two)
                            MiloIconButton(
                                systemName: "shuffle",
                                size: 15,
                                span: 40,
                                glass: true,
                                disabled: busy,
                                action: onShuffle
                            )
                            .accessibilityLabel("Shuffle avatar")
                        }
                    }
                    .sensoryFeedback(.selection, trigger: avatar)

                    VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                        Text("Display name")
                            .font(MiloTheme.Text.meta.weight(.semibold))
                            .foregroundStyle(MiloTheme.muted)

                        TextField("e.g. Scout", text: $name)
                            .focused($focused, equals: .name)
                            .font(MiloTheme.Text.body)
                            .foregroundStyle(MiloTheme.foreground)
                            .padding(.horizontal, MiloTheme.Space.four)
                            .padding(.vertical, MiloTheme.Space.three)
                            .background(MiloTheme.surfaceWarm, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                    }

                    VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                        Text("Mention handle")
                            .font(MiloTheme.Text.meta.weight(.semibold))
                            .foregroundStyle(MiloTheme.muted)

                        HStack(spacing: MiloTheme.Space.one) {
                            Text("@")
                                .font(MiloTheme.Text.body.monospaced())
                                .foregroundStyle(MiloTheme.muted)
                            TextField("optional", text: $handle)
                                .focused($focused, equals: .handle)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .font(MiloTheme.Text.body.monospaced())
                                .foregroundStyle(MiloTheme.foreground)
                        }
                        .padding(.horizontal, MiloTheme.Space.four)
                        .padding(.vertical, MiloTheme.Space.three)
                        .background(MiloTheme.surfaceWarm, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                    }
                }
                .padding(MiloTheme.Space.four)
                .frame(maxWidth: .infinity, alignment: .leading)
                .miloGlassCard(radius: MiloTheme.Radius.xl)

                // Permanent instructions
                VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                    Text("Permanent instructions")
                        .font(MiloTheme.Text.base.weight(.semibold))
                        .foregroundStyle(MiloTheme.foreground)

                    TextField(
                        "Role, perspective, tone, or rules to follow in every session…",
                        text: $instructions,
                        axis: .vertical
                    )
                    .lineLimit(4...9)
                    .focused($focused, equals: .instructions)
                    .font(MiloTheme.Text.body)
                    .foregroundStyle(MiloTheme.foreground)
                    .padding(MiloTheme.Space.four)
                    .frame(maxWidth: .infinity, minHeight: 120, alignment: .topLeading)
                    .miloGlassCard(radius: MiloTheme.Radius.xl)
                    .contentShape(RoundedRectangle(cornerRadius: MiloTheme.Radius.xl))
                    .onTapGesture { focused = .instructions }

                    if showStarters && instructions.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        VStack(spacing: MiloTheme.Space.two) {
                            ForEach(BotRoleStarter.all) { starter in
                                Button {
                                    if trimmedName.isEmpty { name = starter.name }
                                    instructions = starter.instructions
                                    focused = .instructions
                                } label: {
                                    HStack(spacing: MiloTheme.Space.three) {
                                        Image(systemName: starter.icon)
                                            .font(.system(size: 15, weight: .medium))
                                            .foregroundStyle(MiloTheme.accent)
                                            .frame(width: 24, alignment: .center)
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(starter.name)
                                                .font(MiloTheme.Text.base.weight(.medium))
                                                .foregroundStyle(MiloTheme.foreground)
                                            Text(starter.summary)
                                                .font(MiloTheme.Text.meta)
                                                .foregroundStyle(MiloTheme.muted)
                                        }
                                        Spacer(minLength: MiloTheme.Space.two)
                                    }
                                    .padding(.horizontal, MiloTheme.Space.four)
                                    .padding(.vertical, MiloTheme.Space.three)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .miloGlassCard(radius: MiloTheme.Radius.xl, interactive: true)
                                    .contentShape(RoundedRectangle(cornerRadius: MiloTheme.Radius.xl))
                                }
                                .buttonStyle(PressableStyle())
                            }
                        }
                    }
                }
            }
            .padding(.horizontal, MiloTheme.margin)
            .padding(.top, MiloTheme.Space.six)
            .padding(.bottom, MiloTheme.Space.six)
            .frame(maxWidth: 620)
            .frame(maxWidth: .infinity)
        }
        .scrollDismissesKeyboard(.interactively)
        .miloWallpaperBackground()
        .safeAreaInset(edge: .bottom, spacing: 0) {
            MiloWideButton(
                title: submitLabel,
                systemImage: submitSymbol,
                primary: true,
                busy: busy,
                action: onSubmit
            )
            .disabled(!canSubmit)
            .opacity(canSubmit ? 1 : 0.45)
            .padding(.horizontal, MiloTheme.margin)
            .padding(.top, MiloTheme.Space.two)
            .padding(.bottom, MiloTheme.Space.two)
        }
        .presentationDetents([.fraction(0.9), .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(MiloTheme.background)
    }
}

// MARK: - Home Screen

private struct CrewHome<BotCardView: View>: View {
    let bots: [CrewBot]
    let loading: Bool
    let error: String?
    let notice: String?
    /// Whether this page is the tab itself, with no navigation bar above it. It keeps the
    /// row the other tabs reserve for their buttons, so every header starts at one height.
    let isTab: Bool
    let onDismissError: () -> Void
    let onDismissNotice: () -> Void
    let onNewBot: () -> Void
    let onRefresh: () async -> Void
    @ViewBuilder let botCard: (CrewBot) -> BotCardView

    @Environment(AppModel.self) private var model
    @State private var showArchived = false

    private var activeBots: [CrewBot] {
        bots.filter { !$0.isArchived }
    }

    private var archivedBots: [CrewBot] {
        bots.filter { $0.isArchived }
    }

    private var activeBotsCount: Int {
        activeBots.filter { $0.currentState == "running" }.count
    }

    private var totalMissionsCount: Int {
        activeBots.reduce(0) { $0 + $1.assignments.count }
    }

    private var summaryLine: String {
        var parts: [String] = []
        if activeBotsCount > 0 { parts.append("\(activeBotsCount) working") }
        parts.append("\(activeBots.count) \(activeBots.count == 1 ? "bot" : "bots")")
        if totalMissionsCount > 0 {
            parts.append("\(totalMissionsCount) \(totalMissionsCount == 1 ? "mission" : "missions")")
        }
        if !archivedBots.isEmpty {
            parts.append("\(archivedBots.count) archived")
        }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: MiloTheme.Space.six) {
                VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                    HStack(alignment: .center) {
                        HStack(spacing: MiloTheme.Space.two) {
                            Image(systemName: "sparkles")
                                .font(.system(size: 13, weight: .semibold))
                            Text("TEAMMATES")
                                .font(MiloTheme.Text.meta.weight(.semibold))
                                .tracking(1.1)
                        }
                        .foregroundStyle(MiloTheme.accent)

                        Spacer()

                        if !activeBots.isEmpty {
                            CrewAvatarStack(bots: activeBots, animated: true)
                        }
                    }

                    Text("Crew")
                        .font(.largeTitle.weight(.bold))
                        .foregroundStyle(MiloTheme.foreground)
                    Text("Bots you can chat with, automate with triggers, or delegate tasks to.")
                        .font(MiloTheme.Text.body)
                        .foregroundStyle(MiloTheme.muted)

                    Text(summaryLine)
                        .font(MiloTheme.Text.small.weight(.medium))
                        .foregroundStyle(MiloTheme.foreground2)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.top, MiloTheme.Space.one)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, MiloTheme.Space.two)

                if let error { HStack { MiloErrorPill(text: error); Button("Dismiss", action: onDismissError) } }
                if let notice {
                    HStack(spacing: MiloTheme.Space.two) {
                        Text(notice)
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.foreground2)
                        Spacer()
                        Button("Dismiss", action: onDismissNotice)
                            .font(MiloTheme.Text.small.weight(.semibold))
                    }
                    .padding(.horizontal, MiloTheme.Space.four)
                    .padding(.vertical, MiloTheme.Space.three)
                    .background(MiloTheme.surfaceWarm, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                }

                if loading && bots.isEmpty {
                    HStack { Spacer(); ProgressView(); Spacer() }
                        .padding(MiloTheme.Space.six)
                } else if bots.isEmpty {
                    VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                        Image(systemName: "sparkles")
                            .font(.system(size: 22, weight: .medium))
                            .foregroundStyle(MiloTheme.accent)
                        Text("No bots yet")
                            .font(MiloTheme.Text.body.weight(.semibold))
                            .foregroundStyle(MiloTheme.foreground)
                        Text("Create a bot with permanent instructions to chat with it or mention it with @, or ask Milo to delegate a task.")
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.muted)
                    }
                    .padding(MiloTheme.Space.five)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .miloGlassCard(radius: MiloTheme.Radius.xl)
                } else {
                    if !activeBots.isEmpty {
                        VStack(alignment: .leading, spacing: MiloTheme.Space.three + 2) {
                            Text("Bots")
                                .font(MiloTheme.Text.title)
                                .foregroundStyle(MiloTheme.foreground)

                            VStack(spacing: MiloTheme.Space.three + 2) {
                                ForEach(activeBots) { bot in
                                    botCard(bot)
                                }
                            }
                        }
                    }

                    if !archivedBots.isEmpty {
                        DisclosureGroup(isExpanded: $showArchived) {
                            VStack(spacing: MiloTheme.Space.three + 2) {
                                ForEach(archivedBots) { bot in
                                    botCard(bot)
                                }
                            }
                            .padding(.top, MiloTheme.Space.two)
                        } label: {
                            Text("Archived task bots (\(archivedBots.count))")
                                .font(MiloTheme.Text.small.weight(.semibold))
                                .foregroundStyle(MiloTheme.muted)
                        }
                    }
                }
            }
            .padding(.horizontal, MiloTheme.margin)
            .padding(.top, MiloTheme.Space.four)
            .padding(.bottom, MiloTheme.Space.six)
            .frame(maxWidth: 620)
            .frame(maxWidth: .infinity)
        }
        .miloWallpaperBackground()
        .safeAreaInset(edge: .top, spacing: 0) {
            if isTab || model.connectionLine != nil {
                VStack(spacing: MiloTheme.Space.one) {
                    if isTab { Color.clear.frame(height: 46) }
                    ConnectionPill()
                }
                .padding(.horizontal, MiloTheme.margin)
                .padding(.bottom, MiloTheme.Space.two)
                .animation(.smooth(duration: 0.22), value: model.connectionLine)
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            MiloCornerActionButton(title: "New bot", action: onNewBot)
        }
        .refreshable { await onRefresh() }
    }
}
