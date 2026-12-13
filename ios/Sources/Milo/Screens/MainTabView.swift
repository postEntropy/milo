import SwiftUI
import UIKit

/// Authenticated shell: a persistent Chat tab, optional Hub tabs pinned by the user,
/// and the Hub tab itself.
struct MainTabView: View {
    let account: Account
    @Environment(AppModel.self) private var model
    @State private var selectedTab: AppTab = .chat
    @State private var pinnedStore = PinnedTabsStore()
    @State private var hubPath = NavigationPath()
    @State private var pinnedRoutinesPath = NavigationPath()
    @State private var settings = false

    var body: some View {
        TabView(selection: $selectedTab) {
            Tab(value: AppTab.chat) {
                ChatView(
                    account: account,
                    isActiveTab: selectedTab == .chat,
                    settingsOpen: settings,
                    onOpenSettings: { settings = true }
                )
            } label: {
                tabIcon(systemName: "bubble.left.and.bubble.right", label: "Chat", filled: selectedTab == .chat)
            }

            ForEach(pinnedStore.items) { item in
                Tab(value: AppTab.pinned(item)) {
                    pinnedTabView(for: item)
                } label: {
                    if item == .crew {
                        Image(uiImage: TabIconCache.crewImage(filled: selectedTab == .pinned(item)))
                            .accessibilityLabel(item.title)
                    } else {
                        tabIcon(systemName: item.symbol, label: item.title, filled: selectedTab == .pinned(item))
                    }
                }
            }

            Tab(value: AppTab.hub) {
                HubView(
                    account: account,
                    pinnedStore: pinnedStore,
                    path: $hubPath,
                    onOpenChat: { selectedTab = .chat }
                )
            } label: {
                tabIcon(systemName: "square.grid.2x2", label: "Hub", filled: selectedTab == .hub)
            }
        }
        .environment(\.symbolVariants, .none)
        .task { await model.start(at: account) }
        .overlay(alignment: .top) {
            if selectedTab != .chat, !settings {
                MiloNoteToast(topPadding: 52)
            }
        }
        .sheet(isPresented: $settings) {
            SettingsView(account: account) {
                selectedTab = .chat
            }
        }
        .onChange(of: pinnedStore.items) { _, items in
            if case .pinned(let active) = selectedTab, !items.contains(active) {
                selectedTab = .hub
            }
        }
        .onChange(of: model.pendingSession) { _, id in
            guard id != nil else { return }
            selectedTab = .chat
            Task { _ = await model.openPendingSession() }
        }
        .onChange(of: model.pendingRoutine) { _, _ in
            routePendingRoutine()
        }
        .onChange(of: model.pendingShare) { _, share in
            if share != nil { selectedTab = .chat }
        }
        .onChange(of: model.requestedSettingsRoute) { _, route in
            if route != nil { settings = true }
        }
        .onAppear {
            routePendingRoutine()
            if model.pendingShare != nil { selectedTab = .chat }
        }
    }

    private func tabIcon(systemName: String, label: String, filled: Bool) -> some View {
        Image(uiImage: TabIconCache.image(named: systemName, filled: filled))
            .accessibilityLabel(label)
    }

    private func routePendingRoutine() {
        guard let routineId = model.pendingRoutine else { return }
        model.pendingRoutine = nil
        if pinnedStore.contains(.routines) {
            pinnedRoutinesPath = NavigationPath([RoutinesView.Route.detail(routine: routineId)])
            selectedTab = .pinned(.routines)
        } else {
            var next = NavigationPath()
            next.append(HubItem.routines)
            next.append(RoutinesView.Route.detail(routine: routineId))
            hubPath = next
            selectedTab = .hub
        }
    }

    @ViewBuilder
    private func pinnedTabView(for item: HubItem) -> some View {
        switch item {
        case .routines:
            NavigationStack(path: $pinnedRoutinesPath) {
                RoutinesView(account: account, path: $pinnedRoutinesPath, embeddedInHub: false)
                    .navigationDestination(for: RoutinesView.Route.self) { route in
                        RoutinesView.destination(for: route)
                    }
            }
        case .crew:
            CrewView(
                account: account,
                onChatWithBot: { botId in
                    Task {
                        if await model.startBotSession(botId: botId) {
                            selectedTab = .chat
                        }
                    }
                }
            )
        case .taskLists:
            TaskListsView()
        case .analytics:
            AnalyticsView(account: account)
        case .folders:
            FoldersView {
                selectedTab = .chat
            }
        case .memory:
            MemoryView(embeddedInHub: false) { id in
                selectedTab = .chat
                Task {
                    await model.resume(id)
                }
            }
        case .skills:
            SkillsView(embeddedInHub: false)
        case .settings:
            SettingsView(account: account, embeddedInHub: false, showDone: false) {
                selectedTab = .chat
            }
        }
    }
}

/// Renders an SF Symbol into a template `UIImage` using its `.fill` variant when
/// selected (falling back to `.semibold` when a symbol has no `.fill` variant) and
/// normalizes optical size across glyphs of different aspect ratios.
@MainActor
private enum TabIconCache {
    private struct CacheKey: Hashable {
        let name: String
        let filled: Bool
    }

    private static var cache: [CacheKey: UIImage] = [:]
    private static var crewCache: [Bool: UIImage] = [:]
    private static let canvasSide: CGFloat = 26
    private static let basePointSize: CGFloat = 19
    private static let targetOpticalSize: CGFloat = 20.0

    static func crewImage(filled: Bool) -> UIImage {
        if let cached = crewCache[filled] { return cached }
        let rendered = CrewDrawerMark.tabImage(size: 25, canvasSize: canvasSide, filled: filled)
        crewCache[filled] = rendered
        return rendered
    }

    static func image(named systemName: String, filled: Bool) -> UIImage {
        let key = CacheKey(name: systemName, filled: filled)
        if let cached = cache[key] { return cached }

        let (resolvedName, weight, baseSymbol) = resolveSymbol(named: systemName, filled: filled)
        guard let baseSymbol else {
            return UIImage()
        }

        // Measure inked bounds so wide symbols (e.g. overlapping chat bubbles) and compact
        // symbols (e.g. 2x2 grid) share the same optical weight in the tab bar.
        let baseBounds = inkBounds(of: baseSymbol)
        let optical = sqrt(baseBounds.width * baseBounds.height)
        let adjustedPointSize: CGFloat = optical > 0
            ? min(22.0, max(16.5, basePointSize * (targetOpticalSize / optical)))
            : basePointSize
        let symbol = abs(adjustedPointSize - basePointSize) > 0.25
            ? (UIImage(systemName: resolvedName, withConfiguration: UIImage.SymbolConfiguration(pointSize: adjustedPointSize, weight: weight)) ?? baseSymbol)
            : baseSymbol

        let bounds = inkBounds(of: symbol)
        let canvas = CGSize(width: max(ceil(bounds.width) + 2, canvasSide), height: canvasSide)
        let format = UIGraphicsImageRendererFormat.preferred()
        format.opaque = false
        let renderer = UIGraphicsImageRenderer(size: canvas, format: format)
        let rendered = renderer.image { _ in
            let origin = CGPoint(
                x: canvas.width / 2 - bounds.midX,
                y: canvas.height / 2 - bounds.midY
            )
            symbol.draw(in: CGRect(origin: origin, size: symbol.size))
        }.withRenderingMode(.alwaysTemplate)
        cache[key] = rendered
        return rendered
    }

    private static func resolveSymbol(
        named systemName: String,
        filled: Bool
    ) -> (String, UIImage.SymbolWeight, UIImage?) {
        if filled {
            let filledName = "\(systemName).fill"
            let medium = UIImage.SymbolConfiguration(pointSize: basePointSize, weight: .medium)
            if let symbol = UIImage(systemName: filledName, withConfiguration: medium) {
                return (filledName, .medium, symbol)
            }
            let semibold = UIImage.SymbolConfiguration(pointSize: basePointSize, weight: .semibold)
            return (systemName, .semibold, UIImage(systemName: systemName, withConfiguration: semibold))
        }
        let medium = UIImage.SymbolConfiguration(pointSize: basePointSize, weight: .medium)
        return (systemName, .medium, UIImage(systemName: systemName, withConfiguration: medium))
    }

    /// Computes the non-transparent ink bounding box in the image's UIKit point coordinates.
    private static func inkBounds(of image: UIImage) -> CGRect {
        let format = UIGraphicsImageRendererFormat()
        format.scale = image.scale
        format.opaque = false
        let rendered = UIGraphicsImageRenderer(size: image.size, format: format).image { _ in
            image.draw(at: .zero)
        }
        guard let cg = rendered.cgImage else {
            return CGRect(origin: .zero, size: image.size)
        }
        let width = cg.width
        let height = cg.height
        guard width > 0, height > 0 else {
            return CGRect(origin: .zero, size: image.size)
        }

        var pixels = [UInt8](repeating: 0, count: width * height * 4)
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let ctx = CGContext(
            data: &pixels,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width * 4,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            return CGRect(origin: .zero, size: image.size)
        }
        ctx.draw(cg, in: CGRect(x: 0, y: 0, width: width, height: height))

        var minX = width
        var minY = height
        var maxX = -1
        var maxY = -1
        for y in 0..<height {
            for x in 0..<width {
                let alpha = pixels[(y * width + x) * 4 + 3]
                if alpha > 16 {
                    if x < minX { minX = x }
                    if x > maxX { maxX = x }
                    if y < minY { minY = y }
                    if y > maxY { maxY = y }
                }
            }
        }
        guard maxX >= minX, maxY >= minY else {
            return CGRect(origin: .zero, size: image.size)
        }
        let scale = image.scale
        return CGRect(
            x: CGFloat(minX) / scale,
            y: CGFloat(minY) / scale,
            width: CGFloat(maxX - minX + 1) / scale,
            height: CGFloat(maxY - minY + 1) / scale
        )
    }
}
