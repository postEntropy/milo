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
    @State private var hiddenByTab: [AppTab: Bool] = [:]
    @State private var keyboardVisible = false
    @State private var bottomSafeArea: CGFloat = 0
    @Namespace private var tabPillNamespace

    private var showsTabBar: Bool {
        if keyboardVisible { return false }
        if selectedTab == .hub && !hubPath.isEmpty { return false }
        if selectedTab == .pinned(.routines) && !pinnedRoutinesPath.isEmpty { return false }
        return !(hiddenByTab[selectedTab] ?? false)
    }

    var body: some View {
        VStack(spacing: 0) {
            ZStack {
                ChatView(
                    account: account,
                    isActiveTab: selectedTab == .chat,
                    settingsOpen: settings,
                    onOpenSettings: { settings = true }
                )
                .onPreferenceChange(TabBarHiddenKey.self) { hiddenByTab[.chat] = $0 }
                .opacity(selectedTab == .chat ? 1 : 0)
                .allowsHitTesting(selectedTab == .chat)
                .accessibilityHidden(selectedTab != .chat)
                .zIndex(selectedTab == .chat ? 1 : 0)

                ForEach(pinnedStore.items) { item in
                    let tab = AppTab.pinned(item)
                    let active = selectedTab == tab
                    pinnedTabView(for: item)
                        .onPreferenceChange(TabBarHiddenKey.self) { hiddenByTab[tab] = $0 }
                        .opacity(active ? 1 : 0)
                        .allowsHitTesting(active)
                        .accessibilityHidden(!active)
                        .zIndex(active ? 1 : 0)
                }

                HubView(
                    account: account,
                    pinnedStore: pinnedStore,
                    path: $hubPath,
                    onOpenChat: { selectedTab = .chat }
                )
                .onPreferenceChange(TabBarHiddenKey.self) { hiddenByTab[.hub] = $0 }
                .opacity(selectedTab == .hub ? 1 : 0)
                .allowsHitTesting(selectedTab == .hub)
                .accessibilityHidden(selectedTab != .hub)
                .zIndex(selectedTab == .hub ? 1 : 0)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .mask {
                VStack(spacing: 0) {
                    Color.black
                    if showsTabBar && selectedTab != .chat {
                        LinearGradient(
                            colors: [.black, .clear],
                            startPoint: .top,
                            endPoint: .bottom
                        )
                        .frame(height: MiloTheme.Space.two)
                    }
                }
                .padding(.top, -200)
                .padding(.bottom, showsTabBar ? 0 : -200)
            }
            .overlay(alignment: .bottom) {
                if selectedTab != .chat, !settings {
                    MiloNoteToast(edge: .bottom, padding: showsTabBar ? MiloTheme.Space.two : MiloTheme.Space.four)
                }
            }

            if showsTabBar {
                minimalTabBar
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .miloWallpaperBackground()
        .onGeometryChange(for: CGFloat.self) { $0.safeAreaInsets.bottom } action: { bottomSafeArea = $0 }
        .environment(\.symbolVariants, .none)
        .animation(.spring(response: 0.28, dampingFraction: 0.88), value: showsTabBar)
        .sensoryFeedback(.selection, trigger: selectedTab)
        .task { await model.start(at: account) }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
            keyboardVisible = true
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in
            keyboardVisible = false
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

    private var minimalTabBar: some View {
        HStack(spacing: 0) {
            tabBarButton(tab: .chat, label: "Chat") { active in
                tabIcon(systemName: "bubble.left.and.bubble.right", label: "Chat", filled: active)
            }

            ForEach(pinnedStore.items) { item in
                let tab = AppTab.pinned(item)
                let showUpdateOnPinned = item == .settings ? model.updateSummary : nil
                tabBarButton(
                    tab: tab,
                    label: item.title,
                    badgeDot: showUpdateOnPinned?.active == true,
                    badgeCount: showUpdateOnPinned?.active == true ? nil : showUpdateOnPinned?.incoming
                ) { active in
                    if item == .crew {
                        Image(uiImage: TabIconCache.crewImage(filled: active))
                    } else {
                        tabIcon(systemName: item.symbol, label: item.title, filled: active)
                    }
                }
            }

            let showUpdateOnHub = !pinnedStore.contains(.settings) ? model.updateSummary : nil
            tabBarButton(
                tab: .hub,
                label: "Hub",
                badgeDot: showUpdateOnHub?.active == true,
                badgeCount: showUpdateOnHub?.active == true ? nil : showUpdateOnHub?.incoming
            ) { active in
                tabIcon(systemName: "square.grid.2x2", label: "Hub", filled: active)
            }
        }
        .padding(.horizontal, MiloTheme.Space.four)
        .padding(.top, 2)
        .padding(.bottom, bottomSafeArea > 16 ? -min(10, bottomSafeArea - 16) : 2)
    }

    private func tabBarButton<Icon: View>(
        tab: AppTab,
        label: String,
        badgeDot: Bool = false,
        badgeCount: Int? = nil,
        @ViewBuilder icon: (Bool) -> Icon
    ) -> some View {
        let active = selectedTab == tab
        return Button {
            guard selectedTab != tab else { return }
            withAnimation(.spring(response: 0.28, dampingFraction: 0.85)) {
                selectedTab = tab
            }
        } label: {
            ZStack {
                if active {
                    Capsule()
                        .fill(MiloTheme.accent.opacity(0.15))
                        .frame(width: 68, height: 42)
                        .matchedGeometryEffect(id: "activeTabPill", in: tabPillNamespace)
                }
                icon(active)
                    .foregroundStyle(active ? MiloTheme.accent : MiloTheme.muted)
                    .overlay(alignment: .topTrailing) {
                        if badgeDot {
                            Circle()
                                .fill(MiloTheme.accent)
                                .frame(width: 7, height: 7)
                                .offset(x: 6, y: -3)
                        } else if let badgeCount, badgeCount > 0 {
                            Text(UpdateFormatting.count(badgeCount))
                                .font(.system(size: 10, weight: .bold).monospacedDigit())
                                .foregroundStyle(MiloTheme.accentOn)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1)
                                .background(MiloTheme.accent, in: Capsule())
                                .offset(x: 12, y: -6)
                        }
                    }
            }
            .frame(maxWidth: .infinity)
            .frame(height: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .accessibilityAddTraits(active ? [.isSelected] : [])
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

private struct TabBarHiddenKey: PreferenceKey {
    static let defaultValue = false
    static func reduce(value: inout Bool, nextValue: () -> Bool) {
        value = value || nextValue()
    }
}

extension EnvironmentValues {
    @Entry var miloTabBarInset: CGFloat = 0
}

extension View {
    /// Hides the custom root tab bar while this view is visible in the active tab.
    func miloTabBarHidden(_ hidden: Bool) -> some View {
        preference(key: TabBarHiddenKey.self, value: hidden)
    }
}
