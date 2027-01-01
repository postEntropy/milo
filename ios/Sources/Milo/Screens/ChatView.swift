import SwiftUI
import UIKit

private struct StatusBarBlur: View {
    var body: some View {
        Rectangle()
            .fill(.ultraThinMaterial)
            .opacity(0.6)
    }
}

/// The frames, in the window's own space, of every part of the thread that owns a sideways
/// drag of its own — a code block, a table, a slider, a chart's scrub. A drag that begins
/// inside one belongs to it, not to the sessions drawer.
struct SidewaysDragKey: PreferenceKey {
    static let space = "sideways-drag-space"
    static var defaultValue: [CGRect] { [] }
    static func reduce(value: inout [CGRect], nextValue: () -> [CGRect]) {
        value.append(contentsOf: nextValue())
    }
}

/// Where those frames are kept: a plain reference, so a scroll that moves them writes them
/// without re-rendering the screen, which reads them only when a drag has ended.
final class SidewaysDrags {
    var frames: [CGRect] = []
}

/// The session on screen: a floating top bar, the thread, and a floating
/// composer pinned above the keyboard. No rules between the regions — each is
/// carried by its own surface and spacing.
struct ChatView: View {
    private struct SessionTracesTarget: Identifiable {
        let id: String
        let title: String
    }

    let account: Account
    let isActiveTab: Bool
    let settingsOpen: Bool
    let onOpenSettings: () -> Void
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @State private var draft = ""
    @State private var pickedMentions: [PickedMention] = []
    @State private var draftSession = ""
    @State private var fileDrafts: [String: [AttachmentDraft]] = [:]
    /// The words picked out of an answer, held until the reply is sent — the phone's half
    /// of the strip the browser keeps above its field.
    @State private var quote: String?
    /// The files picked for the message being written, held until it is sent — the phone's
    /// half of the field the browser attaches through.
    @State private var drafts: [AttachmentDraft] = []
    /// A message being edited: the turn just before it, which the session is forked at so
    /// the edited words replace it rather than stacking a second copy on top.
    @State private var editing: Int?
    @State private var drawer = false
    @State private var tracesTarget: SessionTracesTarget?
    @State private var picker = false
    /// The composer's panel, when one is open — raised by the `+` or by a long press on the
    /// send control, drawn over the composer, dismissed by a tap anywhere but itself.
    @State private var menu: ComposerMenu?
    /// How tall the composer came out, so the panel opens above it instead of through it.
    /// Read off the composer itself: it grows with the draft and with every strip above the
    /// field, so no constant would place the panel right.
    @State private var composerHeight: CGFloat = 0
    /// How tall the top bar came out, so the line under it is placed where the bar ends.
    @State private var topbarHeight: CGFloat = 0
    /// The session being renamed from this screen — the dots in the top bar name it,
    /// and the shared alert does the rest.
    @State private var renaming: String?
    /// Whether the thread is at its end, read off the scroll itself. What the arrow
    /// above the composer answers to.
    @State private var atEnd = true
    @State private var following = true
    @State private var placed = true
    /// Keeps `.defaultScrollAnchor(.bottom, for: .sizeChanges)` active briefly after
    /// `turnEnd` so the newly added footer (actions, sources) and settled prose
    /// scroll into view instead of landing behind the composer.
    @State private var settlingEnd = false
    @State private var settleTask: Task<Void, Never>?
    @State private var followTask: Task<Void, Never>?
    /// How wide the screen is, so the panel can take a share of it rather than a fixed number
    /// of points — the same column on a phone and on a tablet.
    @State private var screenWidth: CGFloat = 0
    /// The hand's own travel across the card, before it is let go: a lid follows the finger
    /// rather than appearing once the gesture has finished — the platform's own sidebars' move.
    /// Measured from where the drag was claimed, so the card begins under the hand and does not
    /// jump by the distance it took to tell a swipe from a scroll.
    @State private var drag: CGFloat = 0
    /// Whether the drag on the card is the card's to answer — decided once per gesture, as soon
    /// as the hand has said which way it is going, and kept for the rest of it. `nil` while it is
    /// still anybody's. A drag the thread is scrolling is left to the thread; one the card has
    /// claimed freezes the thread under it — see the scroll's own `scrollDisabled`.
    @State private var held: Bool?
    /// Whether a finger is on the card at all, straight off the gesture: a `@GestureState`, so
    /// the platform clears it the moment the touch ends and the thread can never be left frozen
    /// by a swipe that was taken away.
    @GestureState private var touching = false
    /// Keeps scroll measurements without invalidating the thread on each layout pass.
    @MainActor
    private final class ScrollBook {
        /// Whether the person is the one moving the thread — a finger in it, or the glide a
        /// flick left behind. It holds the following off until they have settled, so a reply
        /// is never carried along under their hand.
        var moving = false
        /// The thread's own box, what the words in it take before the room is added, and
        /// where the send's own message sits inside it: what the room is measured from.
        var bare: CGFloat = 0
        var lastFollowedBare: CGFloat = 0
        var followTaskId = UUID()
        var threadHeight: CGFloat = 0
        var viewportHeight: CGFloat = 0
        var sentTop: CGFloat?
        /// Where that claim happened, in the hand's own travel, and where the touch began.
        var dragFrom: CGFloat = 0
        var touch: CGPoint?

        private var cachedMessages: [AppModel.Message] = []
        private var cachedBusy: Bool?
        private var cachedPieces: [ThreadPiece] = []
        private var cachedRegenerate: (message: UUID, prompt: String, upToTurn: Int)?

        func thread(
            for messages: [AppModel.Message],
            busy: Bool
        ) -> (pieces: [ThreadPiece], regenerate: (message: UUID, prompt: String, upToTurn: Int)?) {
            if cachedBusy == busy, cachedMessages == messages {
                return (cachedPieces, cachedRegenerate)
            }
            var out: [ThreadPiece] = []
            var turn = 0
            var answer: AppModel.Message?
            var asked: AppModel.Message?
            var askedTurn = 0

            for message in messages {
                if message.isUser {
                    if message.deliveryId == nil {
                        turn += 1
                        asked = message
                        askedTurn = turn
                    }
                } else if !busy, message.routine == nil, !message.streaming, !message.prose.isEmpty {
                    answer = message
                }

                let count = MessageRow.pieceCount(of: message)
                let whole = message.isUser
                    || message.routine != nil
                    || !(message.cards?.isEmpty ?? true)
                    || message.streaming
                    || count <= MessageRow.chunk
                if whole {
                    out.append(ThreadPiece(message: message, turn: turn, groups: 0..<count, head: true, foot: true))
                    continue
                }
                var start = 0
                while start < count {
                    let end = min(start + MessageRow.chunk, count)
                    out.append(
                        ThreadPiece(
                            message: message,
                            turn: turn,
                            groups: start..<end,
                            head: start == 0,
                            foot: end == count
                        )
                    )
                    start = end
                }
            }

            let offer: (message: UUID, prompt: String, upToTurn: Int)?
            if !busy, let answer, let asked {
                offer = (answer.id, asked.prose, askedTurn - 1)
            } else {
                offer = nil
            }

            cachedMessages = messages
            cachedBusy = busy
            cachedPieces = out
            cachedRegenerate = offer
            return (out, offer)
        }
    }
    /// Held in a plain reference, the way the sideways-drag frames are.
    @State private var book = ScrollBook()
    /// The room the thread keeps under its words: exactly what it takes for the message a send
    /// has just put in to sit at the top of the box, and not a point more, so the thread has
    /// nowhere to scroll but back to that message. It is only opened for a send — a thread
    /// nobody has just written into is left alone, and one that fits gets no room and no
    /// scroll at all. A screen with no words on it rests against the composer, the room's own
    /// floor.
    @State private var room: CGFloat = 1
    /// The thread's own box, what the words in it take before the room is added, and where the
    /// send's own message sits inside it: what the room is measured from. `boxHeight` follows
    /// the live viewport height even while the keyboard is up so the empty state always rests
    /// against the composer without flipping the scroll view's alignment anchor on send.
    @State private var boxHeight: CGFloat = 0
    /// The message a send has just put in — the one the room is opened for, and the one the
    /// scroll waits on — and whether that scroll has been made.
    @State private var sent: UUID?
    /// The parts of the thread that own a sideways drag — a code block, a table, a slider.
    /// Their frames ride up as a preference so a drag can be told where it began; held in
    /// a plain reference, so a scroll that moves them does not re-render the screen.
    @State private var sideways = SidewaysDrags()
    @State private var composing = false
    /// Whether a fresh session is being opened. The words on screen until the daemon answers
    /// are the session being left, so the bar's controls for that session — the new-session
    /// and actions capsule — stand down in the tap's own frame rather than arriving with it
    /// and disappearing a moment later, once the thread is cleared.
    @State private var starting = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var submittingEdit = false
    @State private var editOrigin = ""
    @State private var deleting = false
    @State private var deleteSession = ""
    private enum AccessibleSurface: Hashable { case sessions, panel, sessionsButton }
    @AccessibilityFocusState private var accessibleSurface: AccessibleSurface?

    var body: some View {
        ZStack(alignment: .leading) {
            // Behind: the sessions. The chat sits on top and slides aside to show
            // them, as the ChatGPT app does. The sessions are only drawn while
            // they are open — and until the chat has slid back over them — so
            // nothing of the sidebar can show through the chat at rest.
            sessionsLayer

            // The panel, behind the chat on the other edge: the sessions' own arrangement,
            // mirrored, so the same card uncovers either one. Drawn under the chat rather than
            // over it, while it is up at rest and under a hand dragging the panel's way — the
            // card is what uncovers it, so a peek at it is there for the finger rather than
            // appearing only once the gesture has finished.
            if let showing = panelTabs, panelShown || travel < 0 {
                SidePanel(tabs: showing.tabs, active: showing.active, width: panelWidth) {
                    model.panelOpen = false
                }
                .accessibilityFocused($accessibleSurface, equals: .panel)
                .accessibilityAddTraits(.isModal)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .trailing)
                // The surface comes in from the edge it lives on, while the card goes the other
                // way — one opening rather than a slab of chrome sliding across.
                .transition(.move(edge: .trailing))
            }

            chat
                .accessibilityHidden(UIAccessibility.isVoiceOverRunning && (drawer || panelShown))
                .scrollDisabled(touching && held == true)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .coordinateSpace(.named(SidewaysDragKey.space))
                // The card is the background: it runs under the status bar and the
                // home indicator, and carries the rounded edge and the shadow while
                // the content stays inside the safe area.
                .background {
                    let cardShape = UnevenRoundedRectangle(
                        topLeadingRadius: travel > 0 ? 28 : 0,
                        bottomLeadingRadius: travel > 0 ? 28 : 0,
                        bottomTrailingRadius: travel < 0 ? 28 : 0,
                        topTrailingRadius: travel < 0 ? 28 : 0
                    )
                    cardShape
                        .fill(MiloTheme.background)
                        .shadow(
                            color: travel == 0 ? .clear : MiloTheme.seamShadow,
                            radius: 14,
                            x: travel < 0 ? 2 : -2,
                            y: 0
                        )
                        .overlay {
                            MiloWallpaper()
                                .clipShape(cardShape)
                        }
                        .ignoresSafeArea()
                }
                .overlay(alignment: .top) {
                    if !model.messages.isEmpty {
                        GeometryReader { geometry in
                            StatusBarBlur()
                                .mask {
                                    LinearGradient(
                                        stops: [.init(color: .black, location: 0.45), .init(color: .clear, location: 1)],
                                        startPoint: .top,
                                        endPoint: .bottom
                                    )
                                }
                                .frame(height: geometry.safeAreaInsets.top + MiloTheme.Space.four)
                                .offset(y: -geometry.safeAreaInsets.top)
                                .allowsHitTesting(false)
                                .accessibilityHidden(true)
                        }
                    }
                }
                .offset(x: travel)
                // While either lid is open, the chat is that lid: a tap on it closes what it
                // covers instead of reaching what is underneath. The lid starts where the chat
                // does — its frame still spans the whole screen, because an offset moves what is
                // drawn and not what the view occupies, and a lid over the whole frame swallowed
                // the taps on the surface below it, so choosing something closed the list and
                // changed nothing.
                .overlay {
                    if drawer {
                        Color.clear
                            .contentShape(Rectangle())
                            .padding(.leading, Self.drawerWidth)
                            .onTapGesture { drawer = false }
                    } else if panelShown {
                        Color.clear
                            .contentShape(Rectangle())
                            .padding(.trailing, panelWidth)
                            .onTapGesture { model.panelOpen = false }
                    }
                }

            // The panel a running turn's control raised, and the layer that puts it away: a
            // tap anywhere but the panel closes it, the way the platform's own menu answers a
            // tap outside. That layer is under the panel and over everything else, so the
            // first touch after opening is spent closing rather than reaching the thread or
            // the field behind it.
            if menu == .running {
                let alignment: Alignment = .bottom
                let anchor: UnitPoint = .bottom

                Color.clear
                    .contentShape(Rectangle())
                    .ignoresSafeArea()
                    .onTapGesture { closeMenu() }

                runningPanel
                    .transition(MenuBloom(anchor: anchor))
                    // The composer's own height, and a step of air: the panel stands over
                    // the field rather than covering what is being typed into.
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: alignment)
                    .padding(.horizontal, MiloTheme.margin)
                    .padding(.bottom, composerHeight + MiloTheme.Space.two)
            }
        }
        // The card's own move, keyed on where it rests rather than on where a finger has it: a
        // drag is the hand's own motion and carries the card point for point, so only the
        // opening and the closing — and the fall back of a drag let go short — are animated.
        .accessibilityAction(.escape) {
            if drawer { closeDrawer() }
            else if panelShown { model.panelOpen = false }
            else { closeMenu() }
        }
        .onChange(of: drawer) { _, open in
            guard UIAccessibility.isVoiceOverRunning else { return }
            accessibleSurface = open ? .sessions : .sessionsButton
        }
        .onChange(of: panelShown) { _, open in
            guard UIAccessibility.isVoiceOverRunning else { return }
            accessibleSurface = open ? .panel : .sessionsButton
        }
        .sessionDelete(deleteSession, isPresented: $deleting)
        .overlay(alignment: .top) { MiloNoteToast(edge: .top, padding: topbarHeight + MiloTheme.Space.two) }
        .animation(reduceMotion ? nil : Self.lidMove, value: rest)
        // The panel's own motion, in one place: the control that raises a panel and the layer
        // that dismisses it then cannot animate apart. Opening blooms with a gentle bounce;
        // closing folds straight back into the control.
        .animation(
            reduceMotion ? nil : (menu == .running ? .spring(duration: 0.35, bounce: 0.18) : .spring(duration: 0.22, bounce: 0)),
            value: menu == .running
        )
        .sensoryFeedback(.impact(weight: .light, intensity: 0.7), trigger: menu != nil)
        .sensoryFeedback(.impact(weight: .light), trigger: drawer)
        // The two edges of an answer: a firmer tap when the daemon begins to
        // speak, a softer one when it lands. `busy` cannot be the trigger — it
        // goes up on the send, before the daemon has said anything, so the tap
        // would land on the person's own thumb.
        .sensoryFeedback(.impact(weight: .medium, intensity: 0.6), trigger: model.answerBegan)
        .sensoryFeedback(.impact(flexibility: .soft, intensity: 0.5), trigger: model.answerEnded)
        // A swipe across the thread carries the card with it rather than waiting for the
        // gesture to end: the lid follows the hand, and a drag let go short of a decision falls
        // back where it came from — the platform's own sidebars' move, from wherever the person
        // swipes. Only a mostly sideways drag is the card's, so scrolling the thread is never
        // mistaken for it; one that began inside a box with its own sideways scroll is the
        // box's; and one the card has claimed freezes the thread under it, so the words do not
        // creep while the card is being pulled aside.
        .simultaneousGesture(
            DragGesture(minimumDistance: 24, coordinateSpace: .local)
                .updating($touching) { _, state, _ in state = true }
                .onChanged { value in
                    // A touch begins at a place of its own: clearing here is what keeps a swipe
                    // the system took away from carrying its claim — and its half-open lid —
                    // into the next one, and lets the thread go with it.
                    if book.touch != value.startLocation {
                        book.touch = value.startLocation
                        if held != nil { drag = 0 }
                        held = nil
                        book.dragFrom = 0
                    }
                    let across = value.translation.width
                    let down = value.translation.height
                    // Which way the hand is going, decided once and kept: sideways is the
                    // card's — where that edge has something to show — and up or down is the
                    // thread's, which the card then leaves alone for the rest of the gesture.
                    // A diagonal that has not said yet is nobody's; nothing moves until it does.
                    if held == nil {
                        if abs(across) > abs(down) * 1.5 {
                            held = claims(across, from: value.startLocation)
                            if held == true {
                                book.dragFrom = across
                                // The card uncovers the chats, whichever session it is pulled
                                // from: a work session's project is reached through the Work
                                // tab, where its sessions are listed beside their folder.
                                // The keys go down with the card as it is pulled aside — the
                                // rule opening a lid follows, made here too so the field does
                                // not sit under a swipe with the keyboard left to the scroll,
                                // closing and springing back as the thread is held still.
                                composing = false
                            }
                        } else if abs(down) > abs(across) {
                            held = false
                        }
                    }
                    guard held == true else { return }
                    drag = across - book.dragFrom
                }
                .onEnded { value in
                    let ours = held == true
                    book.touch = nil
                    guard ours else {
                        held = nil
                        drag = 0
                        return
                    }
                    settle(value)
                    // The claim is kept a turn past the touch-up. The platform recognizes a
                    // drag and a tap together while a card is being swiped, so the row the
                    // finger crossed is still asked whether it was pressed — and it is the
                    // card's claim, still standing here, that says it was not. Cleared a turn
                    // later, once this touch-up has been answered and no press can follow it.
                    Task { @MainActor in
                        guard !touching else { return }
                        held = nil
                    }
                }
        )
        .onChange(of: touching) { _, isTouching in
            guard !isTouching else { return }
            // If the system cancelled the drag instead of calling `onEnded`, `@GestureState`
            // still resets `touching` to false. Defer cleanup one turn — matching `onEnded` —
            // so a simultaneous tap on touch-up stays blocked, while a cancelled swipe cannot
            // leave `held == true` or `drag != 0` behind.
            Task { @MainActor in
                guard !touching else { return }
                book.touch = nil
                if held != nil { held = nil }
                if drag != 0 {
                    withAnimation(reduceMotion ? nil : Self.lidMove) { drag = 0 }
                }
            }
        }
        .onPreferenceChange(SidewaysDragKey.self) { sideways.frames = $0 }
        // The screen's own share, which is what the panel's width is a fraction of: measured
        // rather than assumed, so the same screen reads right whichever phone or tablet it is.
        .onGeometryChange(for: CGFloat.self) { proxy in
            proxy.size.width
        } action: { _, width in
            screenWidth = width
        }
        .miloTabBarHidden(drawer || panelShown)
        // The strip answers words picked out of the thread on screen. When the session
        // changes — a new one started, another resumed — that passage is no longer there
        // to answer, so the strip goes with it instead of following into a session it was
        // never picked from.
        .onChange(of: model.sessionId) { _, id in
            if !draftSession.isEmpty && !(submittingEdit && editOrigin == draftSession) {
                UserDefaults.standard.set(draft, forKey: "milo-draft:\(draftSession)")
                fileDrafts[draftSession] = drafts
            }
            draftSession = id
            draft = id.isEmpty ? "" : (UserDefaults.standard.string(forKey: "milo-draft:\(id)") ?? "")
            drafts = fileDrafts[id] ?? []
            quote = nil
            // An edit belongs to the session it was made in; a new one is not the one to
            // fork, so the request is dropped rather than carried over.
            editing = nil
            // What a panel offered belonged to the session that was on screen — a running
            // turn that this one does not have among them.
            closeMenu()
        }
        .onChange(of: draft) { _, text in
            guard !draftSession.isEmpty else { return }
            if text.isEmpty { UserDefaults.standard.removeObject(forKey: "milo-draft:\(draftSession)") }
            else { UserDefaults.standard.set(text, forKey: "milo-draft:\(draftSession)") }
        }
        .sheet(isPresented: $picker) { ModelPickerSheet() }
        .sheet(item: $tracesTarget) { target in
            SessionTracesSheet(account: account, sessionId: target.id, sessionTitle: target.title)
        }
        // One lid at a time: the two surfaces move the same card in opposite directions, and
        // what the model has just shown is the one the card answers to.
        .onChange(of: model.panelOpen) { _, open in
            if open { drawer = false }
        }
        // The keys go down with the panel as they do with the sessions: a surface that carries
        // reading matter is not the field. Watched on where the panel comes up rather than on
        // the choice, so the model bringing one forward on its own drops the keyboard too.
        .onChange(of: panelShown) { _, up in
            if up { composing = false }
        }
        .onChange(of: isActiveTab) { _, active in
            if !active, drawer {
                drawer = false
            }
        }
        // The model draws a reply's unread mark from this: the chat counts as being read
        // only while it is the screen in front.
        .onChange(of: threadOnScreen) { _, visible in model.setThreadOnScreen(visible) }
        .onChange(of: model.pendingShare) { _, share in
            if share != nil { applyPendingShare() }
        }
        .onAppear {
            model.setThreadOnScreen(threadOnScreen)
            applyPendingShare()
        }
        .sessionRename($renaming)
        // Where the files come from: the attachment sheet and the system choosers it opens,
        // shared with a project's own page through `ComposerAttach`.
        .attachmentPickers(
            drafts: $drafts,
            menu: $menu
        ) { message in
            model.showNote(message)
        }
    }

    /// The sessions behind the chat, framed as the layer that sits under it. Named rather
    /// than written into the shell's body, which is a stack of layers as it is.
    private var sessionsLayer: some View {
        SessionsDrawer(
            revealed: drawer,
            swiping: touching && held == true,
            onClose: closeDrawer,
            onNewSession: startSessionFromDrawer,
            onSettings: openSettingsFromDrawer,
            onTraces: { session in
                tracesTarget = SessionTracesTarget(id: session.id, title: session.label)
            }
        )
        .equatable()
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .opacity(sessionsShown ? 1 : 0)
        .animation(sessionsShown ? nil : .linear(duration: 0.01).delay(Self.drawerDuration), value: sessionsShown)
        .allowsHitTesting(drawer && held != true)
        .accessibilityFocused($accessibleSurface, equals: .sessions)
        .accessibilityAddTraits(.isModal)
        .accessibilityHidden(UIAccessibility.isVoiceOverRunning && !drawer)
    }

    /// The panel's tabs and the one in front, when the daemon has any and the sessions are not
    /// the lid that is up: the tab in front is picked here, so the panel never has to draw a
    /// state the daemon cannot send — an index that has gone stale slides back into the list
    /// rather than being trusted to point at it.
    private var panelTabs: (tabs: [PanelTab], active: PanelTab)? {
        // The sessions win while they are up: the drawer's own change closes the panel a moment
        // later, and until it does the two lids would otherwise be on the card at once.
        guard !drawer, let panel = model.panel, !panel.tabs.isEmpty else { return nil }
        return (panel.tabs, panel.tabs[min(max(panel.active, 0), panel.tabs.count - 1)])
    }

    /// Whether the panel is up at rest: the model's own choice about the person's screen, and
    /// only when there is something on it — the browser's own gate, so a switch left on with no
    /// tabs is not an empty lid.
    private var panelShown: Bool { model.panelOpen && hasPanel }

    /// Whether there is a panel to open at all. A swipe that raised an empty lid would be a
    /// gesture that promises a surface there is nothing to put on.
    private var hasPanel: Bool { !(model.panel?.tabs.isEmpty ?? true) }

    /// Whether the sessions are uncovered at all — at rest or under a hand — so the list is
    /// drawn only while something, the opening or the finger, is carrying the card off it.
    private var sessionsShown: Bool { travel > 0 }

    /// Whether the thread is what the person is looking at: the chat's card is the one
    /// showing and the sessions are not over it. A reply that lands while this is false is
    /// unread — leaving the chat before the answer is what that means.
    private var threadOnScreen: Bool { isActiveTab && !settingsOpen && !drawer }

    /// How wide the panel comes out: most of the screen, because it carries reading matter
    /// rather than a list — and never all of it, so the chat it slid over stays the thing the
    /// tap and the drag go back to. Held between a floor and a ceiling, so the share that
    /// reads right on a phone does not become a column of air on a tablet.
    private var panelWidth: CGFloat {
        min(max(screenWidth * 0.9, 300), 480)
    }

    /// Where the card rests when nothing is being dragged: right for the sessions, left for the
    /// panel. They never both ask — the two lids move the same card — so this is one value
    /// rather than two offsets that could come to add up. What a hand is doing to the card rides
    /// on top of it — see `travel`.
    private var rest: CGFloat {
        if drawer { return Self.drawerWidth }
        if panelShown { return -panelWidth }
        return 0
    }

    /// Where the card is drawn: where it rests, carried along by a hand in it. A drag never
    /// reaches past either edge, so a swipe that began on one lid cannot open the other through
    /// the gap — and a drag let go short of a decision falls back to the rest it came from.
    private var travel: CGFloat {
        let raw = rest + drag
        if rest > 0 { return min(rest, max(0, raw)) }
        if rest < 0 { return max(rest, min(0, raw)) }
        return min(Self.drawerWidth, max(-panelWidth, raw))
    }

    private static let drawerWidth: CGFloat = 300

    /// The slide of the chat uncovering the sessions. One value for the move and for
    /// the moment the list under it comes back, so the two cannot drift apart.
    private static let drawerDuration: Double = 0.28
    /// The move the card makes when a lid opens: the same length as the sessions' own slide, so
    /// the list underneath comes back exactly as the card covers it — with a little spring in
    /// it, which is what says a surface has been brought over the chat rather than through it.
    private static let lidMove = Animation.spring(duration: drawerDuration, bounce: 0.16)

    /// A row of the thread: a whole message, or a stretch of a settled turn long enough that
    /// drawing it as one row would lay out every piece of it the moment it came into reach.
    /// `MessageRow.chunk` says how much one row holds; the first row of a turn keeps its head
    /// and the last its foot, so the turn reads the way it did when it was a single row.
    private struct ThreadPiece: Identifiable {
        let message: AppModel.Message
        let turn: Int
        let groups: Range<Int>
        let head: Bool
        let foot: Bool

        /// Where the scroll points: a message's own id on the row that opens it, so a send
        /// still lands on its words, and an id of its own on the rows after it.
        enum Anchor: Hashable {
            case message(UUID)
            case piece(String)
        }

        var anchor: Anchor { head ? .message(message.id) : .piece(id) }

        /// The first piece the turn holds — stable while a turn grows, so a reply being
        /// written keeps the row it is already in.
        var id: String { "\(message.id.uuidString)-\(groups.lowerBound)" }
    }

    /// Whether a sideways drag belongs to the card rather than to the thread: toward an edge
    /// that has something to show — the sessions on the right, the panel on the left — and from
    /// outside anything that owns a sideways drag of its own. A lid already up is the one the
    /// drag answers, whichever way the hand goes; from rest, a routine's, task list's or
    /// project's own page keeps the sessions out of it — a page is left to the platform's own
    /// edge swipe for the way back, and a drag in the middle of one answers nothing.
    private func claims(_ across: CGFloat, from start: CGPoint) -> Bool {
        if drawer || panelShown { return true }
        guard !SelectableText.hasActiveSelection else { return false }
        guard !sideways.frames.contains(where: { $0.contains(start) }) else { return false }
        return across > 0 ? true : hasPanel
    }

    /// Where a drag that has just been let go leaves the card: past halfway, or flicked there,
    /// is a decision about which lid is up; short of that the card falls back to the rest it came
    /// from. Halfway is measured on the lid the card is standing in, so the wide sessions and the
    /// narrower panel are each answered by their own width rather than by a length picked for one
    /// of them.
    private func settle(_ value: DragGesture.Value) {
        let live = travel
        let flick = rest + (value.predictedEndTranslation.width - book.dragFrom)
        let half = (live >= 0 ? Self.drawerWidth : panelWidth) / 2
        withAnimation(reduceMotion ? nil : Self.lidMove) {
            if rest > 0 {
                if live < half || flick < half {
                    drawer = false
                }
            } else if rest < 0 {
                if -live < half || -flick < half { model.panelOpen = false }
            } else if live > 0 {
                if live > half || flick > half {
                    // Settled on what the drag was uncovering: the chats.
                    drawer = true
                }
            } else if live < 0 {
                if -live > half || -flick > half { model.panelOpen = true }
            }
            drag = 0
        }
    }

    /// A session was chosen: the card goes back to the chat, which is where it is read.
    private func closeDrawer() {
        Task { @MainActor in
            drawer = false
        }
    }

    private func applyPendingShare() {
        guard let payload = model.consumePendingShare() else { return }
        if !payload.text.isEmpty {
            draft = draft.isEmpty ? payload.text : "\(draft)\n\n\(payload.text)"
        }
        if !payload.attachments.isEmpty {
            drafts.append(contentsOf: payload.attachments)
        }
        drawer = false
        model.panelOpen = false
        composing = true
    }

    private func startSessionFromDrawer() {
        guard !starting else { return }
        // Inside the tap that asked for it, before the session moves: the cursor is in the
        // field the press just opened, so the next thing said is typed rather than looked
        // for. The browser's own new session takes focus the same way.
        drawer = false
        composing = true
        starting = true
        Task { @MainActor in
            await model.newSession()
            starting = false
            composing = true
        }
    }

    private func openSettingsFromDrawer() {
        drawer = false
        onOpenSettings()
    }

    /// Opening the sessions is leaving the thread: the keys go down with it rather
    /// than sitting under a list that has nothing to type into. The list is re-read
    /// as it opens, so a session started on another surface is there when it does.
    private func openDrawer() {
        composing = false
        // The panel belongs to the composer this screen is showing, and the sessions are
        // leaving it: it goes with the field rather than floating over the list.
        closeMenu()
        // And the two lids move the same card: looking at the sessions is the person's own
        // choice about their screen, which the panel stands down for.
        model.panelOpen = false
        drawer = true
        Task { await model.refreshSessions() }
    }

    /// The words picked out of an answer come to rest in the composer, focused, so what is
    /// typed next is written as the reply to them.
    private func quoteIt(_ words: String) {
        quote = words
        composing = true
    }

    /// The person's own message, back in the composer to be said again. The session forks
    /// at the turn before it, so sending edits the message rather than adding a second one
    /// — the browser's own Edit, over its own fork. `upToTurn` is that turn.
    private func editMessage(_ text: String, upToTurn: Int) {
        draft = text
        quote = nil
        editing = upToTurn
        composing = true
    }

    /// Putting the composer's panel away: from the layer under it, from a line of it that
    /// leaves the composer, and from a screen that leaves the composer behind. Raising one is
    /// the control's own — and both motions are the same, because the stack animates on the
    /// panel's own value rather than each caller asking for it.
    private func closeMenu() {
        menu = nil
    }

    /// Sending, from wherever it is asked for: the field's control and the panel the send
    /// control raises are one action, so they are one function. The words picked out travel
    /// as a quotation ahead of the reply, so what was answered is part of the message and not
    /// only in the reader's head; an edit is a redo from the turn before the message it
    /// changed, so the words go again with the session forked there rather than a second copy
    /// piling on top.
    private func send(_ intent: ClientFrame.Intent = .queue) {
        guard !submittingEdit else { return }
        guard !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !drafts.isEmpty else { return }
        let quotePrefix = quote.map(quotedLead) ?? ""
        let outgoing = quotePrefix + draft
        let trimmedOutgoing = outgoing.trimmingCharacters(in: .whitespacesAndNewlines)
        let mentionRefs = PickedMention.resolve(
            picks: pickedMentions,
            rawDraft: draft,
            quotePrefix: quotePrefix,
            outgoingTrimmed: trimmedOutgoing
        )
        let attached = drafts
        // An edit is a redo from the turn before the message it changed, and a redo has
        // nowhere to put a file: with one attached the words go as a turn of their own —
        // the rule the browser's own composer keeps.
        if let upToTurn = editing, attached.isEmpty {
            submittingEdit = true
            let origin = model.sessionId
            editOrigin = origin
            let originalDraft = draft
            Task {
                let accepted = await model.regenerate(prompt: outgoing, upToTurn: upToTurn, mentions: mentionRefs)
                submittingEdit = false
                if accepted {
                    if UserDefaults.standard.string(forKey: "milo-draft:\(origin)") == originalDraft {
                        UserDefaults.standard.removeObject(forKey: "milo-draft:\(origin)")
                    }
                    if model.sessionId == origin && draft == originalDraft {
                        draft = ""
                        pickedMentions = []
                        quote = nil
                        editing = nil
                    }
                } else if model.sessionId == origin { composing = true }
            }
        } else {
            let queued = withAnimation(reduceMotion ? nil : UserMessageArrival.motion) {
                model.queueDraft(outgoing, intent: intent, drafts: attached, mentions: mentionRefs)
            }
            guard queued else { return }
            draft = ""
            pickedMentions = []
            quote = nil
            drafts = []
            editing = nil
            if let id = model.messages.last(where: { $0.isUser })?.id { armSend(id) }
        }
        // The keys come down with the words: the room the keyboard was holding is where the
        // reply is about to write itself, and the person's own words have gone up to the top
        // of the thread to open it.
        composing = false
    }

    /// Marks the message a send just put in as the one the room and the scroll answer to,
    /// clearing the previous turn's measurement so the room waits for this row's own.
    private func armSend(_ id: UUID) {
        guard sent != id else { return }
        settleTask?.cancel()
        settleTask = nil
        followTask?.cancel()
        followTask = nil
        settlingEnd = false
        book.lastFollowedBare = 0
        // The first message in a session is already at the top of the thread; opening extra
        // room or calling scrollTo while the keyboard drops would only fight the scroll box.
        if model.messages.count == 1 {
            book.bare = 0
            sent = nil
            book.sentTop = nil
            placed = true
            if room != 1 { room = 1 }
            following = true
            return
        }
        sent = id
        book.sentTop = nil
        placed = false
        // A send is the thread's own end — the room below the words is opened for the
        // reply, and the reply is followed from there, whatever the person was doing
        // before the send.
        following = true
    }

    /// What a running turn's panel says when raised from the send control.
    private var runningPanel: some View {
        MenuPanel(rows: [
            MenuRow(title: "Steer the running turn", symbol: "arrow.turn.down.right") {
                closeMenu()
                send(.steer)
            },
            MenuRow(title: "Send after this turn", symbol: "text.append") {
                closeMenu()
                send(.queue)
            },
            MenuRow(title: "Stop the turn", symbol: "stop.fill") {
                closeMenu()
                model.stop()
            },
        ])
    }

    private var chat: some View {
        ScrollViewReader { proxy in
            // These are session-wide scans. Resolve them once per message or busy change;
            // doing either lookup from each row or on every sidebar frame made N messages slow.
            let (threadPieces, regenerationOffer) = book.thread(for: model.messages, busy: model.busy)
            ScrollView {
                // The room sits outside the lazy stack so it is always in the scroll's
                // content size: a lazy stack only measures what is near the viewport, which
                // would leave the room unmeasured whenever the end of the thread begins
                // below the fold.
                VStack(alignment: .leading, spacing: model.messages.isEmpty ? MiloTheme.Space.three : MiloTheme.Space.six) {
                    // The empty state and the lazy stack share one top-leading origin rather
                    // than stacking vertically: when the first message is sent inside
                    // `SettlesIn.motion`, the welcome fades out in place while the first row
                    // begins at the top of the thread from frame zero instead of sitting below
                    // the disappearing welcome for 380ms and snapping up at the end.
                    ZStack(alignment: .topLeading) {
                        if model.switchingSession {
                            let liveHeight = boxHeight > 0 ? boxHeight : book.viewportHeight
                            let loadingHeight = max(0, liveHeight - MiloTheme.Space.four - MiloTheme.Space.three - 1)
                            let avatars: [CrewAvatarModel] = {
                                let fromCrew = model.crewBots.prefix(3).map {
                                    CrewAvatarModel.resolved(wire: $0.avatar, id: $0.id, name: $0.name)
                                }
                                if fromCrew.count == 3 { return Array(fromCrew) }
                                let fallbacks = (fromCrew.count..<3).map {
                                    CrewAvatarModel.fromSeed(id: "loading-\($0)", name: "Milo \($0)")
                                }
                                return fromCrew + fallbacks
                            }()
                            VStack(spacing: MiloTheme.Space.three) {
                                HStack(spacing: MiloTheme.Space.three) {
                                    ForEach(Array(avatars.enumerated()), id: \.offset) { _, avatar in
                                        CrewBotAvatar(avatar: avatar, size: 36, animated: true)
                                    }
                                }
                                Text("Loading session…")
                                    .font(MiloTheme.Text.meta)
                                    .foregroundStyle(MiloTheme.muted)
                            }
                            .frame(maxWidth: .infinity, minHeight: loadingHeight, alignment: .center)
                            .transition(.opacity)
                            .id(Self.threadTop)
                        } else if model.messages.isEmpty {
                            let liveHeight = boxHeight > 0 ? boxHeight : book.viewportHeight
                            let welcomeHeight = max(0, liveHeight - MiloTheme.Space.four - MiloTheme.Space.three - 1)
                            WelcomeView(
                                claimed: held == true,
                                keyboardUp: composing,
                                typing: !draft.isEmpty || !drafts.isEmpty,
                                availableHeight: welcomeHeight
                            )
                            .frame(
                                minHeight: welcomeHeight,
                                alignment: .center
                            )
                            .animation(reduceMotion ? nil : .spring(duration: 0.35, bounce: 0.14), value: composing)
                            .transition(
                                reduceMotion
                                    ? .opacity
                                    : .opacity.combined(with: .scale(scale: 0.97, anchor: .center)).combined(with: .offset(y: 10))
                            )
                            .id(Self.threadTop)
                        }
                        LazyVStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                            ForEach(Array(threadPieces.enumerated()), id: \.element.id) { index, piece in
                                let isSent = piece.head && piece.message.id == sent
                                let space = Self.threadSpace
                                MessageRow(
                                    message: piece.message,
                                    turn: piece.turn,
                                    regenerate: regenerationOffer.flatMap { offer in
                                        offer.message == piece.message.id
                                            ? (prompt: offer.prompt, upToTurn: offer.upToTurn)
                                            : nil
                                    },
                                    onQuote: quoteIt,
                                    onEdit: editMessage,
                                    onRestore: { message in
                                        guard let id = message.deliveryId, let text = model.deliveryText(id) else { return }
                                        draft = [draft, text].filter { !$0.isEmpty }.joined(separator: "\n\n")
                                        drafts.append(contentsOf: message.drafts)
                                        model.dismissDelivery(id)
                                        composing = true
                                    },
                                    groups: piece.groups,
                                    head: piece.head,
                                    foot: piece.foot,
                                    canQuoteMessage: index < threadPieces.count - 1
                                )
                                .equatable()
                                // The pieces of one turn sit a step apart, and a turn stands
                                // a longer step from the one before it: the rhythm the rows
                                // had when a turn was always one row.
                                .padding(.top, index > 0 && piece.head ? MiloTheme.Space.three : 0)
                                // A send is what draws this: the user's bubble launches up out of
                                // the composer, while assistant parts settle gently in place.
                                .transition(
                                    piece.message.isUser
                                        ? (reduceMotion ? AnyTransition.opacity : AnyTransition(UserMessageArrival()))
                                        : (reduceMotion ? AnyTransition.opacity : AnyTransition(SettlesIn()))
                                )
                                // Named so a send can put these words at the top of the thread — and,
                                // for the message the send just put in, told where it sits in the
                                // thread, which is what the room under the words is measured from.
                                .id(piece.anchor)
                                .onGeometryChange(for: CGFloat?.self) { geometry in
                                    isSent ? geometry.frame(in: .named(space)).minY : nil
                                } action: { _, top in
                                    guard let top else { return }
                                    book.sentTop = top
                                    sizeRoom(proxy)
                                }
                            }
                            if !model.busy, !model.followUps.isEmpty,
                               let last = model.messages.last, !last.isUser, !last.streaming {
                                FollowUpRow(items: model.followUps) { suggestion in
                                    withAnimation(SettlesIn.motion) {
                                        model.send(suggestion)
                                    }
                                }
                                .padding(.top, MiloTheme.Space.two)
                                .transition(.opacity.combined(with: .offset(y: 4)))
                            }
                        }
                    }
                    // The end of the thread, as something to be pointed at: where the arrow goes
                    // back to, and where a send takes the person. It carries the room under the
                    // last words — a screenful of the thread, less what they already take — so a
                    // send can put the person's own message at the top with the reply's space
                    // open beneath it, and so the room gives way to the reply as it grows and
                    // the thread's end stays where the words end.
                    Color.clear.frame(height: room).id(Self.threadEnd)
                        // Where the room begins is the words' own height, whatever the room's
                        // own is: a size taken with the room already subtracted comes back
                        // answering the room it was just handed, which is the measurement
                        // feeding itself that a send once died of. This one is the thread's,
                        // and the room's height cannot move it.
                        .onGeometryChange(for: CGFloat.self) { geometry in
                            geometry.frame(in: .named(Self.threadSpace)).minY
                        } action: { _, top in
                            let grew = top > book.bare + 0.5
                            book.bare = top
                            sizeRoom(proxy)
                            if grew { followStreamEnd(proxy) }
                        }
                }
                .padding(.horizontal, MiloTheme.margin)
                .padding(.top, MiloTheme.Space.four)
                // The thread's own space: a message's place in it is measured here, where the
                // scroll cannot move it.
                .coordinateSpace(.named(Self.threadSpace))
                // A session opened from the drawer swaps its words here: the kept thread and
                // the one the handshake brought cross-fade rather than one replacing the other
                // in a single frame.
                .id(model.threadHandover)
                .transition(ThreadSwap())
                // The thread sits close over the composer: the last line belongs to the
                // thing being typed, not a hand's width above it.
            }
            // The thread hangs from its own top: a send puts the person's words up there and
            // the reply writes itself downward in the room below. What has grown past the
            // screen is carried along as it is written, while the person is at the end — see
            // `following`. Keeping the anchor fixed at `.top` avoids flipping the scroll view's
            // alignment mid-send when the first message arrives.
            .defaultScrollAnchor(.top)
            // Once the reply fills the room below a send, let the scroll view hold its
            // own bottom edge as content grows. A scrollTo from the size callback can
            // change the lazy stack's measured size and trigger that same callback.
            .defaultScrollAnchor(following && (model.busy || settlingEnd) && placed && room <= 1 ? .bottom : .top, for: .sizeChanges)
            .defaultScrollAnchor(.top, for: .alignment)
            .scrollDismissesKeyboard(.interactively)
            // Frozen the moment the card has claimed the drag: a sideways swipe that pulled the
            // thread along would creep the words under the card as it is carried aside. Gated on
            // the touch as well as the claim, so a swipe taken away mid-gesture unfreezes it.
            .scrollDisabled(touching && held == true)
            .scrollEdgeEffectStyle(.soft, for: .vertical)
            // Asked of the scroll box, the way the browser asks its own: the end is the
            // end within a hundred points, so the arrow does not appear while the last
            // line is still in sight. The room under the words is not content the arrow
            // could be pointing at — it is empty by design, held for the reply — so the
            // end is measured from where the words stop rather than from the box's own
            // bottom; otherwise a flick of the thumb reads as having left the thread
            // behind while every word of it is still on screen.
            .onScrollGeometryChange(for: Bool.self) { geometry in
                // `contentOffset.y` starts at `-contentInsets.top`, while `containerSize.height`
                // already excludes top/bottom insets; add `contentInsets.top` so 0 is the exact bottom.
                geometry.contentSize.height - room - (geometry.contentOffset.y + geometry.contentInsets.top) - geometry.containerSize.height < 120
            } action: { _, atEnd in
                self.atEnd = atEnd
                // The end back in sight is the reply followed again — unless the person is
                // the one moving the thread there. A thread with no words in it has no end
                // to be carried to: the welcome sits against the composer on its own, and
                // the empty moment a session passes through on its way to its replay arms
                // nothing.
                if atEnd, !book.moving, !model.messages.isEmpty { following = true }
            }
            // A content size that changed is the box having laid out what it was handed: the
            // sizing is asked again, and a send whose room the box took is scrolled into the
            // top that room was opened for. The words' own height is read off the thread below,
            // never off this size — a height taken from the size less the room is the room
            // answering itself, and a send that kept answering is one the system's watchdog
            // takes away.
            .onScrollGeometryChange(for: CGSize.self) { geometry in
                geometry.contentSize
            } action: { _, _ in
                sizeRoom(proxy)
            }
            .onScrollGeometryChange(for: CGFloat.self) { geometry in
                geometry.containerSize.height
            } action: { _, height in
                book.viewportHeight = height
                if model.messages.isEmpty, boxHeight != height {
                    boxHeight = height
                }
                guard !drawer, !panelShown, held != true else { return }
                // While the keyboard is up for typing, the box is temporarily shorter by
                // the keyboard's height; a send drops the keyboard at once, so keeping the
                // full height means the room is already sized for the open screen the
                // message is landing on. If the box grows further as the keyboard finishes
                // clearing, the room grows with it without re-triggering the scroll animation
                // on every frame.
                guard (!composing && placed) || height > book.threadHeight else { return }
                book.threadHeight = height
                sizeRoom(proxy)
            }
            .onChange(of: model.messages.isEmpty) { _, empty in
                if empty, boxHeight != book.viewportHeight {
                    boxHeight = book.viewportHeight
                }
            }
            // The person's own move, read off the platform's phase rather than guessed at
            // from the thread's distance to its end: the reply's growth moves that distance
            // too, and the two cannot be told apart by it. A thread in the person's hand is
            // theirs until they settle it, and where they settle it is where the following
            // starts again.
            .onScrollPhaseChange { _, phase in
                switch phase {
                case .tracking, .interacting, .decelerating:
                    book.moving = true
                    following = false
                    placed = true
                    followTask?.cancel()
                    followTask = nil
                    settleTask?.cancel()
                    settleTask = nil
                    settlingEnd = false
                case .idle:
                    book.moving = false
                    following = atEnd
                case .animating:
                    break
                }
            }
            // A send puts the person's own words at the top of the thread, never at its end:
            // the keyboard goes down with the send, and the room it was taking is where the
            // answer writes itself. The scroll waits for that room to measure itself — the room
            // is only known once the words are in — and settles once the scroll view has laid
            // that room out.
            .onChange(of: model.messages.last?.id) { _, _ in
                guard let words = model.messages.last, words.isUser else { return }
                let id = words.id
                if composing { composing = false }
                armSend(id)
                // A send is taken to the thread's end whatever the person was reading: the
                // scroll is the thread's own end rather than the new row, so it is the same
                // motion whether the room under it is open yet or not — and it is a motion,
                // not a jump, because a thread left far above the send is still a place the
                // person is being taken out of. The end also brings the row into reach, where
                // the lazy stack lays it out and the room can be measured from it.
                Task { @MainActor in
                    if sent == id, book.sentTop == nil {
                        withAnimation(.smooth(duration: 0.35)) {
                            proxy.scrollTo(Self.threadEnd, anchor: .bottom)
                        }
                    }
                }
            }
            // A session opens on its own content. The thread is emptied before the daemon
            // replays, and a scroll left where the old thread was leaves the empty state
            // outside the visible region — where a lazy stack draws nothing, so the screen
            // comes out blank. Putting the scroll back on it makes the welcome appear every
            // time, and a thread with words in it takes over from there as it grows.
            .onChange(of: model.sessionId) { oldId, id in
                // When the handshake assigns the id to a fresh session the person has already
                // sent a first message into, leave that message's scroll state intact.
                if oldId.isEmpty, !model.messages.isEmpty, !model.openedFromNotice {
                    return
                }
                // The room is measured off the last message, and the last message is the one
                // session's; the next thread measures its own before the room means anything.
                book.bare = 0
                book.lastFollowedBare = 0
                book.sentTop = nil
                sent = nil
                placed = true
                followTask?.cancel()
                followTask = nil
                if room != 1 { room = 1 }
                // A different thread: whether its reply is followed is left to the end this
                // one opens at, read off the scroll as usual, rather than carried over from
                // the thread left behind.
                following = false
                // Every resumed session opens at its newest content, including one opened
                // from a reply notice. Wait for the handshake's replay before pointing the
                // lazy stack at the end; an empty session's end is its welcome.
                model.openedFromNotice = false
                Task { @MainActor in
                    await Task.yield()
                    guard model.sessionId == id else { return }
                    if model.messages.isEmpty {
                        proxy.scrollTo(Self.threadTop, anchor: .top)
                    } else {
                        proxy.scrollTo(Self.threadEnd, anchor: .bottom)
                    }
                }
            }
            .onChange(of: model.switchingSession) { wasSwitching, switching in
                guard wasSwitching, !switching else { return }
                book.bare = 0
                book.lastFollowedBare = 0
                book.sentTop = nil
                sent = nil
                placed = true
                followTask?.cancel()
                followTask = nil
                if room != 1 { room = 1 }
                following = false
                model.openedFromNotice = false
                Task { @MainActor in
                    await Task.yield()
                    guard !model.switchingSession else { return }
                    if model.messages.isEmpty {
                        proxy.scrollTo(Self.threadTop, anchor: .top)
                    } else {
                        proxy.scrollTo(Self.threadEnd, anchor: .bottom)
                    }
                }
            }
            // Returning to the app lands at the end of the active session so anything
            // that arrived while the phone was away is immediately in view.
            .onChange(of: scenePhase) { oldPhase, phase in
                guard phase == .active, oldPhase != .active, isActiveTab else { return }
                book.moving = false
                following = true
                placed = true
                guard !model.messages.isEmpty else { return }
                Task { @MainActor in
                    await Task.yield()
                    guard !book.moving, following, !model.messages.isEmpty else { return }
                    proxy.scrollTo(Self.threadEnd, anchor: .bottom)
                }
            }
            // If reconnecting after returning to the app replays new messages while
            // following the end, keep the newest content in view.
            .onChange(of: model.messages.count) { _, _ in
                guard following, !book.moving, placed, room <= 1 else { return }
                guard !(model.messages.last?.isUser == true) else { return }
                Task { @MainActor in
                    await Task.yield()
                    guard following, !book.moving, !model.messages.isEmpty else { return }
                    proxy.scrollTo(Self.threadEnd, anchor: .bottom)
                }
            }
            // When a turn finishes while following the bottom, the message footer
            // (actions, sources) appears in the same update that clears `model.busy`.
            // Hold bottom-anchoring through layout and scroll the footer into view.
            .onChange(of: model.answerEnded) { _, _ in
                guard following, !book.moving, placed, !model.messages.isEmpty else { return }
                settlingEnd = true
                settleTask?.cancel()
                settleTask = Task { @MainActor in
                    await Task.yield()
                    if following, !book.moving, placed, room <= 1, !model.messages.isEmpty {
                        withAnimation(.smooth(duration: 0.25)) {
                            proxy.scrollTo(Self.threadEnd, anchor: .bottom)
                        }
                    }
                    try? await Task.sleep(for: .milliseconds(350))
                    if !Task.isCancelled {
                        settlingEnd = false
                    }
                }
            }
            .safeAreaInset(edge: .top, spacing: 0) {
                topbar
                    // How tall the bar came out, so the line under it knows where it starts.
                    .onGeometryChange(for: CGFloat.self) { proxy in
                        proxy.size.height
                    } action: { _, height in
                        topbarHeight = height
                    }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) { bottom(proxy) }
            // The line floats over the thread, under the bar: it takes no room from what is
            // being read, and comes and goes as a fade rather than a jump.

        }
    }

    /// The end of the thread, as an id the scroll view answers to.
    private static let threadEnd = "thread-end"
    /// The thread's own space, for measuring where a message sits in it.
    nonisolated private static let threadSpace = "thread-space"
    /// The empty state's own id, so a session that opens can put the scroll back on it.
    private static let threadTop = "thread-top"
    /// The way back to the end: the box the thumb finds, and how far it floats above the
    /// composer it rides over.
    private static let jumpSpan: CGFloat = 40

    /// Whether the way back to the end is offered: there is a thread to go back to, and the
    /// end of it is not in sight.
    private var showJump: Bool { !model.messages.isEmpty && !atEnd }

    /// The end of the thread, brought back into view rather than jumped to — the browser's
    /// own control, in the platform's own glass.
    ///
    /// It rides over the composer instead of standing above it in the column, and it stays
    /// on screen to fade rather than being taken off and put back: what the thread is
    /// scrolled in has to keep its height while a thumb is moving it, because the scroll's
    /// own bar reads how far along the thread is off exactly that height — a box that grows
    /// and shrinks as a control comes and goes is a bar that jumps under the finger.
    private func jumpToEnd(_ proxy: ScrollViewProxy) -> some View {
        Button {
            // A jump is an explicit handoff back to the live end. A drag or its
            // deceleration may have turned following off; let the tap take ownership
            // before the scroll starts, so incoming reply growth cannot pull against it.
            book.moving = false
            following = true
            book.lastFollowedBare = book.bare
            withAnimation(.smooth(duration: 0.3)) { proxy.scrollTo(Self.threadEnd, anchor: .bottom) }
        } label: {
            Image(systemName: "arrow.down")
                .font(.system(size: 17, weight: .medium))
                .foregroundStyle(MiloTheme.foreground)
                .frame(width: Self.jumpSpan, height: Self.jumpSpan)
        }
        .glassEffect(.regular.interactive(), in: Circle())
        .accessibilityLabel("Go to the latest")
        .opacity(showJump ? 1 : 0)
        .allowsHitTesting(showJump)
        .accessibilityHidden(!showJump)
        .animation(.smooth(duration: 0.22), value: showJump)
    }

    /// Smoothly keeps the latest streamed lines pinned above the composer while the person
    /// is following the end. Coalesced briefly so rapid token arrivals glide down as one
    /// continuous motion rather than restarting a scroll animation on every token.
    private func followStreamEnd(_ proxy: ScrollViewProxy) {
        guard following, !book.moving, (model.busy || settlingEnd), room <= 1, !model.messages.isEmpty else { return }
        guard book.bare > book.lastFollowedBare + 2 else { return }
        guard followTask == nil else { return }
        let token = UUID()
        book.followTaskId = token
        followTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(60))
            defer {
                if book.followTaskId == token { followTask = nil }
            }
            guard !Task.isCancelled, following, !book.moving, room <= 1, !model.messages.isEmpty else { return }
            book.lastFollowedBare = book.bare
            if reduceMotion {
                proxy.scrollTo(Self.threadEnd, anchor: .bottom)
            } else {
                withAnimation(.smooth(duration: 0.22)) {
                    proxy.scrollTo(Self.threadEnd, anchor: .bottom)
                }
            }
        }
    }

    /// Sizes the room beneath the thread so the message a send just put in can sit at the
    /// top, and scrolls that message there once the scroll view has laid the room out.
    private func sizeRoom(_ proxy: ScrollViewProxy) {
        guard sent != nil else {
            if room != 1 { room = 1 }
            return
        }
        guard let sentTop = book.sentTop, book.bare > sentTop, book.threadHeight > 0 else { return }
        // A boxful is the most the room can ask for: the thread under the sent words is at
        // least as tall as where they begin, so a boxful less that is the ceiling.
        let next = min(book.threadHeight, max(1, sentTop + book.threadHeight - book.bare))
        if abs(next - room) > 0.5 || (next <= 1 && room > 1) {
            // A measurement is not a motion: the room is opened at once, so the words below
            // it are laid out against the height it really has rather than at the end of an
            // animation. An animated room is a box whose size lags the state that decides it,
            // which is what makes a measurement of it answer the last one.
            var still = Transaction()
            still.disablesAnimations = true
            withTransaction(still) { room = next }
        } else if !placed {
            placed = true
            // The room is measured. Place the send after SwiftUI leaves this layout pass.
            let message = sent
            Task { @MainActor in
                guard sent == message, following, !book.moving else { return }
                withAnimation(.smooth(duration: 0.35)) {
                    proxy.scrollTo(Self.threadEnd, anchor: .bottom)
                }
            }
        }
    }

    private var topbar: some View {
        VStack(spacing: MiloTheme.Space.one) {
            // One row, not a title floating over it: the name takes the room the
            // controls leave and truncates there, so it cannot run under them however
            // long it comes. A title centred on the screen would have to clear the
            // wider side twice over, and on a phone with the session capsule and the
            // panel's control that is almost no name at all.
            HStack(spacing: MiloTheme.Space.three) {
                // The platform's own glass button: it takes the tap itself, so the
                // swipe on the screen cannot swallow it. The routines screen offers the
                // same control over its own top, so the way back to the sessions is one
                // press away on either screen — see `SessionsButton`.
                SessionsButton(action: openDrawer)
                    .accessibilityFocused($accessibleSurface, equals: .sessionsButton)
                    // The bar's two ends are what share the room, and they share it equally,
                    // so the name between them lands on the screen's own middle rather than
                    // on the middle of the gap the controls leave — the right end holds two
                    // controls and the left one, and that difference was the tilt.
                    .frame(maxWidth: .infinity, alignment: .leading)

                if let activeBot = model.sessionBot {
                    HStack(spacing: MiloTheme.Space.two) {
                        CrewBotAvatar(
                            avatar: CrewAvatarModel.resolved(wire: activeBot.avatar, id: activeBot.id, name: activeBot.name),
                            size: 26
                        )
                        Text(activeBot.name)
                            .font(MiloTheme.Text.small.weight(.semibold))
                            .foregroundStyle(MiloTheme.foreground)
                            .lineLimit(1)
                    }
                    .padding(.leading, MiloTheme.Space.two)
                    .padding(.trailing, MiloTheme.Space.three)
                    .padding(.vertical, MiloTheme.Space.one + 1)
                    .glassEffect(.regular, in: Capsule())
                }

                // Starting a new session and acting on this one: one surface holding both,
                // the way this platform pairs two controls that belong together. The
                // platform's glass button draws a surface of its own, so two of them side
                // by side are two surfaces however close they sit; the capsule is one, and
                // each half keeps the size the platform's own control would have had —
                // its 30pt glyph box with the house's 8pt around it. Both are offered only
                // where there is a session to leave — and not while the next one is being
                // opened, when the words below still belong to the session being left.
                HStack(spacing: MiloTheme.Space.three) {
                    if !model.messages.isEmpty, !starting {
                        HStack(spacing: 0) {
                            Button {
                                startSessionFromDrawer()
                            } label: {
                                topGlyph("square.and.pencil")
                                    .frame(width: 46, height: 46)
                                    .contentShape(Rectangle())
                            }
                            .accessibilityLabel("New session")

                            Menu {
                                sessionActions(
                                    onRename: { renaming = model.sessionId },
                                    onTraces: {
                                        let label = model.sessions.first { $0.id == model.sessionId }?.label ?? "Session"
                                        tracesTarget = SessionTracesTarget(id: model.sessionId, title: label)
                                    },
                                    onExport: { Task { await model.export(model.sessionId) } },
                                    onCopy: { model.copyId(model.sessionId) },
                                    onDelete: { deleteSession = model.sessionId; deleting = true }
                                )
                            } label: {
                                topGlyph("ellipsis")
                                    .frame(width: 46, height: 46)
                                    .contentShape(Rectangle())
                            }
                            .accessibilityLabel("Session actions")
                        }
                        .foregroundStyle(MiloTheme.foreground)
                        .buttonStyle(PressableStyle())
                        .contentShape(Capsule())
                        .glassEffect(.regular.interactive(), in: Capsule())
                    }

                    // The panel's own way back, offered only where there is something on it: a
                    // control that opens an empty pane is one that promises what it cannot do.
                    // The browser's topbar control, for the browser's own reason — and at the
                    // bar's trailing end, the side the panel itself comes in from, so the
                    // control sits where the thing it opens does.
                    if hasPanel {
                        Button { model.panelOpen.toggle() } label: {
                            Image(systemName: "sidebar.right")
                                .font(.system(size: 19, weight: .semibold))
                                .foregroundStyle(MiloTheme.foreground)
                                .frame(width: 30, height: 30)
                        }
                        .buttonStyle(.glass)
                        .buttonBorderShape(.circle)
                        .controlSize(.regular)
                        .tint(MiloTheme.foreground)
                        .accessibilityLabel(model.panelOpen ? "Hide the panel" : "Show the panel")
                    }
                }
                // The other end of the same share: the leading control and this group give
                // way by the same amount, which is what keeps the name on the middle.
                .frame(maxWidth: .infinity, alignment: .trailing)
            }
            .frame(minHeight: 46)
            // The name gives way as the controls appear, and comes back as they go.
            .animation(.smooth(duration: 0.22), value: hasPanel)

            ConnectionPill()
        }
        .padding(.horizontal, MiloTheme.margin)
        .padding(.bottom, MiloTheme.Space.two)
        // The line comes and goes as a fade rather than a jump, the way the notice over the
        // thread does: the two are the same kind of thing, a state said once and then gone.
        .animation(.smooth(duration: 0.22), value: model.connectionLine)
    }

    /// The mark a glass control in the top bar wears: one size, so the row's buttons
    /// cannot come out at three different weights — and one tone, the foreground's own,
    /// so the bar's controls are not the accent the pointer is spent on.
    private func topGlyph(_ name: String) -> some View {
        Image(systemName: name)
            .font(.system(size: 20, weight: .semibold))
            .foregroundStyle(MiloTheme.foreground)
            .frame(width: 30, height: 30)
    }

    private func bottom(_ proxy: ScrollViewProxy) -> some View {
        VStack(spacing: MiloTheme.Space.two) {
            if let pending = model.pending {
                PermissionBar(pending: pending)
            }
            Composer(
                draft: $draft,
                pickedMentions: $pickedMentions,
                quote: $quote,
                drafts: $drafts,
                editing: $editing,
                focused: $composing,
                menu: $menu,
                send: send,
                // A session in a project is a work session: its composer carries the plan
                // switch and the model on the field's line. An ordinary chat keeps the model
                // in the `+` panel.
                work: model.sessionProject != nil,
                onModel: {
                    closeMenu()
                    picker = true
                }
            )
                // How tall the composer came out, so the panel opens above it rather than
                // through it — see `composerHeight`.
                .onGeometryChange(for: CGFloat.self) { proxy in
                    proxy.size.height
                } action: { _, height in
                    composerHeight = height
                }
                // The way back to the end, floating over the composer's own edge. An
                // overlay draws and takes taps without taking room, so the column under the
                // thread is the same whether the arrow is up or not.
                .overlay(alignment: .top) {
                    jumpToEnd(proxy)
                        .offset(y: -(Self.jumpSpan + MiloTheme.Space.two))
                }
        }
        .padding(.bottom, MiloTheme.Space.two)
    }
}

struct WelcomeView: View {
    /// Whether the card is answering a swipe in the touch now on it. The platform hands a
    /// drag and a press to the same touch at once, so a line the finger crossed on its way
    /// would take the lift for a press of its own; the card's own claim is what says it was
    /// a swipe and the line goes unanswered — the row is wide, and the finger never leaves it.
    let claimed: Bool
    let keyboardUp: Bool
    let typing: Bool
    let availableHeight: CGFloat
    @Environment(AppModel.self) private var model
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var pressCount = 0

    /// Drops the greeting when the keyboard + accessory bar leave too little vertical
    /// room so the strip never slips behind the composer.
    private var showHero: Bool {
        guard !typing else { return false }
        if model.sessionBot != nil { return true }
        if keyboardUp, availableHeight > 0, availableHeight < 135 { return false }
        return true
    }

    var body: some View {
        let contentTransition: AnyTransition = reduceMotion
            ? .opacity
            : .opacity.combined(with: .scale(scale: 0.96, anchor: .center))
        let stripTransition: AnyTransition = reduceMotion
            ? .opacity
            : .opacity.combined(with: .offset(y: 8))

        return VStack(spacing: 0) {
            Spacer(minLength: keyboardUp && model.sessionBot == nil ? MiloTheme.Space.two : MiloTheme.Space.three)

            if !typing {
                if showHero {
                    hero
                        .transition(contentTransition)

                    if model.sessionBot == nil {
                        if keyboardUp {
                            Spacer(minLength: MiloTheme.Space.three)
                        } else {
                            Spacer()
                                .frame(height: MiloTheme.Space.five)
                        }
                    }
                }

                if model.sessionBot == nil {
                    Group {
                        if keyboardUp {
                            keyboardStrip
                                .transition(stripTransition)
                        } else {
                            let starters = model.suggestions.filter { !isResumeSuggestion($0) }
                            if !starters.isEmpty {
                                CenteredFlowLayout(
                                    horizontalSpacing: MiloTheme.Space.two,
                                    verticalSpacing: MiloTheme.Space.two
                                ) {
                                    ForEach(starters) { suggestion in
                                        pill(suggestion, isResume: false, compact: false)
                                    }
                                }
                                .transition(contentTransition)
                            }
                        }
                    }
                    .animation(reduceMotion ? nil : .spring(duration: 0.35, bounce: 0.14), value: keyboardUp)
                    .animation(reduceMotion ? nil : .easeInOut(duration: 0.3), value: model.ideas)
                    .transition(contentTransition)
                }
            }

            if !keyboardUp || model.sessionBot != nil {
                Spacer(minLength: MiloTheme.Space.four)
                if !keyboardUp,
                   model.sessionBot == nil,
                   !typing,
                   let resume = model.suggestions.first(where: isResumeSuggestion) {
                    resumeRow(resume)
                        .transition(stripTransition)
                } else {
                    Spacer(minLength: 0)
                }
            }
        }
        .frame(maxWidth: .infinity)
        .animation(reduceMotion ? nil : .spring(duration: 0.35, bounce: 0.14), value: keyboardUp)
        .animation(reduceMotion ? nil : .spring(duration: 0.28, bounce: 0.08), value: typing)
        .sensoryFeedback(.impact(flexibility: .soft, intensity: 0.5), trigger: pressCount)
    }

    @ViewBuilder
    private var hero: some View {
        if let bot = model.sessionBot {
            let avatar = CrewAvatarModel.resolved(wire: bot.avatar, id: bot.id, name: bot.name)
            let haloTone = Color.hex(MiloPaletteId.resolve(avatar.palette).preset.logoTop)
            VStack(alignment: .center, spacing: keyboardUp ? MiloTheme.Space.two : MiloTheme.Space.three) {
                ZStack {
                    Circle()
                        .fill(haloTone.opacity(keyboardUp ? 0.16 : 0.24))
                        .frame(width: keyboardUp ? 64 : 114, height: keyboardUp ? 64 : 114)
                        .blur(radius: keyboardUp ? 14 : 20)
                    if !keyboardUp {
                        Circle()
                            .fill(haloTone.opacity(0.14))
                            .frame(width: 100, height: 100)
                    }
                    CrewBotAvatar(
                        avatar: avatar,
                        size: keyboardUp ? 48 : 78,
                        animated: true
                    )
                }

                VStack(alignment: .center, spacing: MiloTheme.Space.one) {
                    Text(bot.name)
                        .font(keyboardUp ? MiloTheme.Text.body.weight(.semibold) : MiloTheme.Text.title)
                        .foregroundStyle(MiloTheme.foreground)
                        .multilineTextAlignment(.center)

                    if let handle = bot.handle, !handle.isEmpty {
                        Text("@\(handle)")
                            .font(MiloTheme.Text.small.monospaced())
                            .foregroundStyle(MiloTheme.muted)
                    } else if !keyboardUp {
                        Text("Start a session with \(bot.name).")
                            .font(MiloTheme.Text.base)
                            .foregroundStyle(MiloTheme.mutedStrong)
                            .multilineTextAlignment(.center)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .center)
        } else {
            VStack(alignment: .center, spacing: keyboardUp ? MiloTheme.Space.two : MiloTheme.Space.three) {
                ZStack {
                    Circle()
                        .fill(MiloTheme.accent.opacity(keyboardUp ? 0.14 : 0.16))
                        .frame(width: keyboardUp ? 48 : 74, height: keyboardUp ? 48 : 74)
                        .blur(radius: keyboardUp ? 12 : 20)
                    MiloMark(size: keyboardUp ? 26 : 42)
                        .frame(width: keyboardUp ? 34 : 52, height: keyboardUp ? 34 : 52)
                }

                VStack(alignment: .center, spacing: MiloTheme.Space.one) {
                    Text("What's on your mind?")
                        .font(keyboardUp ? MiloTheme.Text.body.weight(.medium) : MiloTheme.Text.title)
                        .foregroundStyle(keyboardUp ? MiloTheme.foreground2 : MiloTheme.foreground)
                        .multilineTextAlignment(.center)

                    if !keyboardUp {
                        Text("Let's make something of it.")
                            .font(MiloTheme.Text.base)
                            .foregroundStyle(MiloTheme.muted)
                            .multilineTextAlignment(.center)
                            .transition(.opacity)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .center)
        }
    }

    private func isResumeSuggestion(_ suggestion: Suggestion) -> Bool {
        if case .resume = suggestion.act { return true }
        return false
    }

    private var keyboardStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: MiloTheme.Space.two) {
                ForEach(model.suggestions) { suggestion in
                    pill(suggestion, isResume: isResumeSuggestion(suggestion), compact: true)
                }
            }
        }
        .contentMargins(.horizontal, MiloTheme.margin, for: .scrollContent)
        .padding(.horizontal, -MiloTheme.margin)
        .fixedSize(horizontal: false, vertical: true)
        .scrollClipDisabled()
        .marksSidewaysDrag()
    }

    private func pill(_ suggestion: Suggestion, isResume: Bool, compact: Bool) -> some View {
        Button {
            press(suggestion)
        } label: {
            HStack(spacing: MiloTheme.Space.one + 2) {
                Image(systemName: suggestion.symbol)
                    .font(.system(size: compact ? 12 : 13, weight: .medium))
                    .foregroundStyle(isResume ? MiloTheme.accent : MiloTheme.mutedStrong)

                Text(suggestion.title)
                    .font(MiloTheme.Text.small.weight(isResume ? .medium : (compact ? .regular : .medium)))
                    .foregroundStyle(compact ? MiloTheme.foreground2 : MiloTheme.foreground)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .frame(maxWidth: compact ? 200 : nil, alignment: .leading)
            }
            .padding(.horizontal, compact ? MiloTheme.Space.three : MiloTheme.Space.three + 2)
            .frame(height: compact ? 32 : 36)
            .glassEffect(
                isResume
                    ? .regular.tint(MiloTheme.accent.opacity(0.16)).interactive()
                    : .regular.interactive(),
                in: Capsule()
            )
            .contentShape(Capsule())
        }
        .buttonStyle(PressableStyle())
    }

    private func resumeRow(_ suggestion: Suggestion) -> some View {
        Button {
            press(suggestion)
        } label: {
            HStack(alignment: .center, spacing: MiloTheme.Space.three) {
                Image(systemName: suggestion.symbol)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(MiloTheme.accent)
                    .frame(width: 28, height: 28)
                    .background(MiloTheme.accent.opacity(0.14), in: Circle())

                VStack(alignment: .leading, spacing: 1) {
                    Text(suggestion.title)
                        .font(MiloTheme.Text.small.weight(.semibold))
                        .foregroundStyle(MiloTheme.foreground)
                        .lineLimit(1)
                        .truncationMode(.tail)

                    Text(suggestion.detail)
                        .font(MiloTheme.Text.meta)
                        .foregroundStyle(MiloTheme.muted)
                        .lineLimit(1)
                }

                Spacer(minLength: MiloTheme.Space.two)

                Image(systemName: "chevron.right")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(MiloTheme.muted)
            }
            .padding(.horizontal, MiloTheme.Space.three)
            .padding(.vertical, MiloTheme.Space.two + 2)
            .frame(maxWidth: .infinity, alignment: .leading)
            .miloGlassCard(
                radius: MiloTheme.Radius.lg,
                tint: MiloTheme.accent.opacity(0.12),
                interactive: true
            )
            .contentShape(RoundedRectangle(cornerRadius: MiloTheme.Radius.lg))
        }
        .buttonStyle(PressableStyle())
    }

    private func press(_ suggestion: Suggestion) {
        // A lift the card has claimed was the end of a swipe, not a press of this line.
        guard !claimed else { return }
        pressCount += 1
        switch suggestion.act {
        case .send(let prompt): withAnimation(SettlesIn.motion) { model.send(prompt) }
        case .resume(let id): Task { await model.resume(id) }
        }
    }
}

/// Dynamic quick-reply and follow-up suggestion pills shown under the last assistant message.
private struct FollowUpRow: View {
    let items: [String]
    let onTap: (String) -> Void

    var body: some View {
        CenteredFlowLayout(
            horizontalSpacing: MiloTheme.Space.two,
            verticalSpacing: MiloTheme.Space.two,
            centered: false
        ) {
            ForEach(Array(items.enumerated()), id: \.element) { index, item in
                FollowUpChip(text: item, index: index) {
                    UIImpactFeedbackGenerator(style: .light).impactOccurred()
                    onTap(item)
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Suggested replies")
    }
}

private struct FollowUpChip: View {
    let text: String
    let index: Int
    let action: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var appeared = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: MiloTheme.Space.one + 2) {
                Image(systemName: "arrow.turn.down.right")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(MiloTheme.mutedStrong)

                Text(text)
                    .font(MiloTheme.Text.small.weight(.medium))
                    .foregroundStyle(MiloTheme.foreground)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
            }
            .padding(.horizontal, MiloTheme.Space.three + 2)
            .padding(.vertical, MiloTheme.Space.two + 1)
            .frame(minHeight: 36)
            .glassEffect(.regular.interactive(), in: Capsule())
            .contentShape(Capsule())
        }
        .buttonStyle(PressableStyle())
        .opacity(appeared || reduceMotion ? 1 : 0)
        .scaleEffect(appeared || reduceMotion ? 1 : 0.92, anchor: .leading)
        .offset(y: appeared || reduceMotion ? 0 : 10)
        .blur(radius: appeared || reduceMotion ? 0 : 3)
        .onAppear {
            guard !appeared else { return }
            if reduceMotion {
                appeared = true
            } else {
                withAnimation(
                    .spring(response: 0.42, dampingFraction: 0.78)
                        .delay(Double(index) * 0.065)
                ) {
                    appeared = true
                }
            }
        }
    }
}

/// Centers suggestion capsules cleanly across wrapped rows without fixed column widths.
private struct CenteredFlowLayout: Layout {
    var horizontalSpacing: CGFloat
    var verticalSpacing: CGFloat
    var centered: Bool = true

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        let rows = computeRows(maxWidth: maxWidth, subviews: subviews)
        let height = rows.enumerated().reduce(CGFloat(0)) { total, item in
            let rowHeight = item.element.map(\.size.height).max() ?? 0
            return total + rowHeight + (item.offset > 0 ? verticalSpacing : 0)
        }
        let width = proposal.width ?? (rows.map { rowWidth($0) }.max() ?? 0)
        return CGSize(width: width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let rows = computeRows(maxWidth: bounds.width, subviews: subviews)
        var y = bounds.minY
        for row in rows {
            let rowHeight = row.map(\.size.height).max() ?? 0
            var x = centered ? bounds.midX - rowWidth(row) / 2 : bounds.minX
            for item in row {
                item.subview.place(
                    at: CGPoint(x: x, y: y + (rowHeight - item.size.height) / 2),
                    proposal: ProposedViewSize(item.size)
                )
                x += item.size.width + horizontalSpacing
            }
            y += rowHeight + verticalSpacing
        }
    }

    private struct Placed {
        let subview: LayoutSubview
        let size: CGSize
    }

    private func rowWidth(_ row: [Placed]) -> CGFloat {
        guard !row.isEmpty else { return 0 }
        return row.reduce(0) { $0 + $1.size.width } + horizontalSpacing * CGFloat(row.count - 1)
    }

    private func computeRows(maxWidth: CGFloat, subviews: Subviews) -> [[Placed]] {
        var rows: [[Placed]] = []
        var current: [Placed] = []
        var usedWidth: CGFloat = 0

        for subview in subviews {
            var size = subview.sizeThatFits(ProposedViewSize(width: maxWidth.isFinite ? maxWidth : nil, height: nil))
            if maxWidth.isFinite, size.width > maxWidth {
                size.width = maxWidth
            }
            let needed = current.isEmpty ? size.width : usedWidth + horizontalSpacing + size.width
            if !current.isEmpty, needed > maxWidth {
                rows.append(current)
                current = [Placed(subview: subview, size: size)]
                usedWidth = size.width
            } else {
                current.append(Placed(subview: subview, size: size))
                usedWidth = needed
            }
        }
        if !current.isEmpty { rows.append(current) }
        return rows
    }
}
