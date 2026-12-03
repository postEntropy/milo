import SwiftUI

/**
 The routines surface: the list, one routine's own page — what it does, whether it is on,
 and the runs it has produced — or the one field that makes a new one, because turning a
 sentence into a schedule is the model's job, not the person's. The browser's own shape,
 drawn from the phone's tokens.

 It lives beside the chat rather than in Settings: a routine is a thing you use, not a
 setting you configure.
 */
struct RoutinesView: View {
    let account: Account
    @Binding var path: NavigationPath
    let embeddedInHub: Bool

    @Environment(AppModel.self) private var model
    @State private var showingNewRoutine = false

    /// Where this page can navigate: one routine's page.
    enum Route: Hashable {
        case detail(routine: String)
    }

    @ViewBuilder
    static func destination(for route: Route) -> some View {
        switch route {
        case .detail(let routine):
            RoutineDetail(routineId: routine)
                .toolbarVisibility(.hidden, for: .tabBar)
        }
    }

    var body: some View {
        RoutineList(
            embeddedInHub: embeddedInHub,
            onSelect: { path.append(Route.detail(routine: $0)) },
            onCompose: { showingNewRoutine = true }
        )
        .toolbar(embeddedInHub ? .visible : .hidden, for: .navigationBar)
        .navigationBarTitleDisplayMode(.inline)
        .sheet(isPresented: $showingNewRoutine) {
            NewRoutine(account: account)
        }
        // The permission the reminders need, asked once, the first time the screen opens.
        .task { await model.askToRemind() }
    }
}

// MARK: - The list

private struct RoutineList: View {
    let embeddedInHub: Bool
    let onSelect: (String) -> Void
    let onCompose: () -> Void

    @Environment(AppModel.self) private var model
    @State private var feed: [RoutineFeedEntry] = []
    @State private var feedError: String?
    @State private var feedErrorIsConnection = false
    /// The output being read, risen from the bottom of the screen. A timeline row reads
    /// its run here rather than opening the routine behind it: the person asked for the
    /// output, not for the page it belongs to.
    @State private var reading: ReadingRun?
    @State private var showAllOutputs = false
    @State private var showFinished = false
    @State private var removing: RoutineSummary?

    private var enabled: Int { model.routines.filter(\.enabled).count }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: MiloTheme.Space.six) {
                VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                    HStack(spacing: MiloTheme.Space.two) {
                        Image(systemName: "clock")
                            .font(.system(size: 13, weight: .semibold))
                        Text("AUTOMATION")
                            .font(MiloTheme.Text.meta.weight(.semibold))
                            .tracking(1.1)
                    }
                    .foregroundStyle(MiloTheme.accent)

                    Text("Routines")
                        .font(.largeTitle.weight(.bold))
                        .foregroundStyle(MiloTheme.foreground)
                    Text("Tasks Milo handles on a schedule.")
                        .font(MiloTheme.Text.body)
                        .foregroundStyle(MiloTheme.muted)

                    HStack(spacing: MiloTheme.Space.two) {
                        Label("\(enabled) active", systemImage: "bolt.fill")
                        Text("·").foregroundStyle(MiloTheme.muted)
                        Text("\(model.routines.count) total")
                            .foregroundStyle(MiloTheme.muted)
                        Spacer()
                    }
                    .font(MiloTheme.Text.small.weight(.medium))
                    .padding(.top, MiloTheme.Space.one)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(MiloTheme.Space.five)
                .miloGlassCard(radius: MiloTheme.Radius.xl)

                if model.notificationsAllowed == false {
                    Label("Reminders are off. Allow notifications in Settings.", systemImage: "bell.slash")
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.muted)
                        .padding(MiloTheme.Space.four)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(MiloTheme.surfaceWarm, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.lg))
                }

                VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                    HStack {
                        Text("Your routines")
                            .font(MiloTheme.Text.title)
                            .foregroundStyle(MiloTheme.foreground)
                    }

                    if let error = model.routinesError, model.routines.isEmpty {
                        VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                            Text(error).font(MiloTheme.Text.small).foregroundStyle(MiloTheme.danger)
                            Button("Try again") { Task { await model.refreshRoutines() } }
                                .buttonStyle(.glass)
                        }
                        .padding(MiloTheme.Space.four)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .miloGlassCard()
                    } else if model.routines.isEmpty {
                        VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                            Image(systemName: model.routinesLoading ? "hourglass" : "sparkles")
                                .font(.system(size: 22, weight: .medium))
                                .foregroundStyle(MiloTheme.accent)
                            Text(model.routinesLoading ? "Reading routines…" : "A little time back, every day.")
                                .font(MiloTheme.Text.body.weight(.semibold))
                                .foregroundStyle(MiloTheme.foreground)
                            Text("Describe what Milo should do and when. Your routines will show up here.")
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.muted)
                        }
                        .padding(MiloTheme.Space.five)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .miloGlassCard()
                    } else {
                        let visible = model.routines.filter { !$0.finished }
                        if visible.isEmpty {
                            Text("No active routines.")
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.muted)
                                .padding(MiloTheme.Space.four)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .miloGlassCard()
                        } else {
                            VStack(spacing: MiloTheme.Space.two) {
                                ForEach(visible) { routine in
                                    RoutineRow(
                                        routine: routine,
                                        onOpen: { onSelect(routine.id) },
                                        onRun: { Task { await model.runRoutine(routine.id) } },
                                        onToggle: { Task { await model.setRoutineEnabled(routine.id, enabled: !routine.enabled) } },
                                        onRemove: { removing = routine }
                                    )
                                }
                            }
                        }
                    }
                }

                if let feedError, !(feedErrorIsConnection && model.connectionLine != nil) {
                    VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                        Text("Recent outputs")
                            .font(MiloTheme.Text.title)
                            .foregroundStyle(MiloTheme.foreground)
                        Text(feedError)
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.danger)
                        Button("Try again") { Task { await loadFeed() } }
                            .font(MiloTheme.Text.small.weight(.semibold))
                    }
                    .padding(MiloTheme.Space.four)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .miloGlassCard()
                } else if !feed.isEmpty {
                    VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                        Text("Recent outputs")
                            .font(MiloTheme.Text.title)
                            .foregroundStyle(MiloTheme.foreground)
                        ForEach(showAllOutputs ? feed : Array(feed.prefix(4))) { entry in
                            Button {
                                reading = ReadingRun(
                                    run: RoutineRun(id: entry.runId, at: entry.at),
                                    name: entry.routine
                                )
                            } label: {
                                VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                                    HStack(spacing: MiloTheme.Space.two) {
                                        Image(systemName: routineSymbol(entry.icon))
                                            .font(.system(size: 13, weight: .medium))
                                            .foregroundStyle(MiloTheme.muted)
                                        Text(entry.routine).font(MiloTheme.Text.base.weight(.semibold))
                                            .foregroundStyle(MiloTheme.foreground)
                                        Spacer()
                                        Text(RelativeTime.when(entry.at)).font(MiloTheme.Text.meta)
                                            .foregroundStyle(MiloTheme.muted)
                                    }
                                    Text(entry.answer.isEmpty ? "No words — the run sent a file." : entry.answer)
                                        .font(MiloTheme.Text.small)
                                        .foregroundStyle(MiloTheme.foreground2)
                                        .lineLimit(3)
                                }
                                .padding(MiloTheme.Space.four)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .miloGlassCard(interactive: true)
                            }
                            .buttonStyle(PressableStyle())
                        }
                        if feed.count > 4 {
                            Button(showAllOutputs ? "Show fewer" : "Show all \(feed.count)") {
                                withAnimation(.easeInOut(duration: 0.2)) { showAllOutputs.toggle() }
                            }
                            .font(MiloTheme.Text.small.weight(.semibold))
                            .foregroundStyle(MiloTheme.foreground2)
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
            .padding(.horizontal, MiloTheme.margin)
            .padding(.top, MiloTheme.Space.four)
            .padding(.bottom, MiloTheme.Space.four)
            .frame(maxWidth: 620)
            .frame(maxWidth: .infinity)
        }
        .miloWallpaperBackground()
        .safeAreaInset(edge: .top, spacing: 0) {
            if !embeddedInHub || model.connectionLine != nil {
                VStack(spacing: MiloTheme.Space.one) {
                    if !embeddedInHub, model.routines.contains(where: \.finished) {
                        HStack(spacing: 0) {
                            Spacer(minLength: 0)
                            finishedMenu
                                .glassEffect(.regular.interactive(), in: Circle())
                        }
                        .frame(minHeight: 46)
                    }
                    ConnectionPill()
                }
                .padding(.horizontal, MiloTheme.margin)
                .padding(.bottom, MiloTheme.Space.two)
                .animation(.smooth(duration: 0.22), value: model.connectionLine)
            }
        }
        .toolbar {
            if embeddedInHub, model.routines.contains(where: \.finished) {
                ToolbarItem(placement: .topBarTrailing) {
                    finishedMenu
                }
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            MiloCornerActionButton(
                title: "New routine",
                disabled: model.busy,
                action: onCompose
            )
        }
        .refreshable {
            await model.refreshRoutines()
            await loadFeed()
        }
        .task { await model.refreshRoutines() }
        .task { await loadFeed() }
        .onChange(of: model.onlineEpoch) { _, _ in
            Task { await loadFeed() }
        }
        // The output itself, risen from the bottom of the screen — the same drawer a
        // run on a routine's page opens, over the list it was read from.
        .sheet(item: $reading) { open in
            RunDetail(run: open.run, name: open.name)
        }
        .sheet(isPresented: $showFinished) {
            FinishedRoutinesSheet(onSelect: { id in
                showFinished = false
                onSelect(id)
            })
        }
        .confirmationDialog(
            "Remove the routine “\(removing?.label ?? "")”?",
            isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
            titleVisibility: .visible
        ) {
            Button("Remove", role: .destructive) {
                if let routine = removing {
                    Task { await model.removeRoutine(routine.id) }
                }
                removing = nil
            }
        }
    }

    private var finishedMenu: some View {
        Menu {
            menuItem(
                "Finished (\(model.routines.filter(\.finished).count))",
                "checkmark.circle"
            ) {
                showFinished = true
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: embeddedInHub ? 16 : 20, weight: .semibold))
                .foregroundStyle(MiloTheme.foreground)
                .frame(width: embeddedInHub ? 32 : 46, height: embeddedInHub ? 32 : 46)
                .contentShape(Circle())
        }
        .foregroundStyle(MiloTheme.foreground)
        .buttonStyle(PressableStyle())
        .accessibilityLabel("Routine actions")
    }

    private func loadFeed() async {
        do {
            feed = try await model.routineFeed()
            feedError = nil
            feedErrorIsConnection = false
        } catch is CancellationError {
            return
        } catch {
            if model.consumeConnectionError(error) {
                feedError = nil
                feedErrorIsConnection = false
            } else {
                feedErrorIsConnection = AppModel.isConnectionError(error)
                feedError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            }
        }
    }
}

private struct FinishedRoutinesSheet: View {
    let onSelect: (String) -> Void

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var removing: RoutineSummary?

    private var finished: [RoutineSummary] {
        model.routines.filter(\.finished)
    }

    var body: some View {
        DetailSheet {
            VStack(alignment: .leading, spacing: MiloTheme.Space.five) {
                HStack(alignment: .top, spacing: MiloTheme.Space.three) {
                    VStack(alignment: .leading, spacing: MiloTheme.Space.one) {
                        Text("Finished")
                            .font(MiloTheme.Text.title)
                            .foregroundStyle(MiloTheme.foreground)
                        Text("Routines that reached their run limit or finished their schedule.")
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

                if finished.isEmpty {
                    Text("No finished routines.")
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.muted)
                        .padding(MiloTheme.Space.four)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(MiloTheme.surface, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.lg))
                } else {
                    VStack(spacing: MiloTheme.Space.two) {
                        ForEach(finished) { routine in
                            RoutineRow(
                                routine: routine,
                                onOpen: { onSelect(routine.id) },
                                onRun: { Task { await model.runRoutine(routine.id) } },
                                onToggle: nil,
                                onRemove: { removing = routine }
                            )
                        }
                    }
                }
            }
        }
        .confirmationDialog(
            "Remove the routine “\(removing?.label ?? "")”?",
            isPresented: Binding(get: { removing != nil }, set: { if !$0 { removing = nil } }),
            titleVisibility: .visible
        ) {
            Button("Remove", role: .destructive) {
                if let routine = removing {
                    Task { await model.removeRoutine(routine.id) }
                }
                removing = nil
            }
        }
    }
}

private struct RoutineRow: View {
    let routine: RoutineSummary
    let onOpen: () -> Void
    let onRun: () -> Void
    var onToggle: (() -> Void)? = nil
    let onRemove: () -> Void

    private var statusColor: Color {
        if routine.finished { return MiloTheme.muted }
        return routine.enabled ? MiloTheme.success : MiloTheme.warning
    }

    var body: some View {
        HStack(alignment: .center, spacing: MiloTheme.Space.three) {
            ZStack(alignment: .bottomTrailing) {
                Image(systemName: routineSymbol(routine.icon))
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(MiloTheme.foreground2)
                    .frame(width: 34, height: 34)
                    .background(MiloTheme.surfaceRaised, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md))

                Circle()
                    .fill(statusColor)
                    .frame(width: 9, height: 9)
                    .overlay(Circle().stroke(MiloTheme.surface, lineWidth: 2))
                    .offset(x: 2, y: 2)
            }

            VStack(alignment: .leading, spacing: MiloTheme.Space.one) {
                Text(routine.label)
                    .font(MiloTheme.Text.body.weight(.semibold))
                    .foregroundStyle(MiloTheme.foreground)
                    .lineLimit(1)
                Text("\(routine.whenLabel) · \(routine.targetLabel)")
                    .font(MiloTheme.Text.small)
                    .foregroundStyle(MiloTheme.muted)
                    .lineLimit(1)
                Text("\(RoutineWording.stateLabel(routine)) · \(RoutineWording.state(routine))")
                    .font(MiloTheme.Text.meta.weight(.medium))
                    .foregroundStyle(routine.failed ? MiloTheme.danger : MiloTheme.foreground2)
                    .lineLimit(1)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
            .onTapGesture(perform: onOpen)
            .accessibilityAddTraits(.isButton)

            HStack(spacing: MiloTheme.Space.two) {
                Button(action: onRun) {
                    Image(systemName: "play.fill")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(MiloTheme.success)
                        .frame(width: 34, height: 34)
                        .contentShape(Circle())
                }
                .buttonStyle(PressableStyle())
                .background(MiloTheme.success.opacity(0.16), in: Circle())
                .accessibilityLabel("Run \(routine.label) now")

                if !routine.finished, let onToggle {
                    let pauseTone = routine.enabled ? MiloTheme.warning : MiloTheme.foreground2
                    let iconName = routine.enabled ? "pause.fill" : "play.circle.fill"
                    Button(action: onToggle) {
                        Image(systemName: iconName)
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(pauseTone)
                            .frame(width: 34, height: 34)
                            .contentShape(Circle())
                    }
                    .buttonStyle(PressableStyle())
                    .background(pauseTone.opacity(0.16), in: Circle())
                    .accessibilityLabel(routine.enabled ? "Pause \(routine.label)" : "Resume \(routine.label)")
                }
            }
        }
        .padding(.horizontal, MiloTheme.Space.four)
        .padding(.vertical, MiloTheme.Space.three + 2)
        .miloGlassCard(interactive: true)
        .contentShape(RoundedRectangle(cornerRadius: MiloTheme.Radius.lg))
        .contextMenu {
            menuItem("Run now", "play.fill", action: onRun)
            if !routine.finished, let onToggle {
                menuItem(routine.enabled ? "Pause" : "Resume", routine.enabled ? "pause.fill" : "play.circle.fill", action: onToggle)
            }
            Button(role: .destructive, action: onRemove) {
                Label("Remove", systemImage: "trash")
            }
            .tint(Color(.systemRed))
        }
    }
}

// MARK: - One routine

private struct RoutineDetail: View {
    let routineId: String

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var runs: [RoutineRun] = []
    @State private var feed: [RoutineFeedEntry] = []
    @State private var total = 0
    @State private var runsError: String?
    @State private var runsErrorIsConnection = false
    /// The run being read, risen from the bottom of the screen — nil while none is.
    @State private var reading: ReadingRun?
    @State private var working = false
    @State private var confirmRemove = false
    @State private var editing = false
    /// Whether the whole of what the routine was asked is open on its card, rather than
    /// the first lines of it.
    @State private var promptOpen = false

    private static let page = 20

    private var routine: RoutineSummary? { model.routines.first { $0.id == routineId } }

    var body: some View {
        // Drawn the way the list it came from is drawn: cards on the page's own tone, and
        // nothing ruled between them.
        ScrollView {
            VStack(alignment: .leading, spacing: MiloTheme.Space.six) {
                if let routine {
                    // What the routine is, at a glance: whether it is on, what it is called,
                    // what it was asked to do, and where its answer goes.
                    VStack(alignment: .leading, spacing: MiloTheme.Space.four) {
                        HStack(alignment: .center, spacing: MiloTheme.Space.two) {
                            let tone = routine.finished ? MiloTheme.muted : (routine.enabled ? MiloTheme.success : MiloTheme.warning)
                            HStack(spacing: MiloTheme.Space.one + 2) {
                                Circle().fill(tone).frame(width: 7, height: 7)
                                Text(routine.finished ? "Finished" : (routine.enabled ? "Active" : "Paused"))
                                    .font(MiloTheme.Text.meta.weight(.semibold))
                                    .foregroundStyle(tone)
                            }
                            .padding(.horizontal, MiloTheme.Space.two + 2)
                            .padding(.vertical, MiloTheme.Space.one)
                            .background(tone.opacity(0.14), in: Capsule())

                            Spacer()

                            HStack(spacing: MiloTheme.Space.one + 2) {
                                Image(systemName: "paperplane.fill")
                                    .font(.system(size: 10, weight: .semibold))
                                Text(routine.targetLabel)
                                    .font(MiloTheme.Text.meta.weight(.medium))
                                    .lineLimit(1)
                            }
                            .foregroundStyle(MiloTheme.muted)
                            .padding(.horizontal, MiloTheme.Space.two + 2)
                            .padding(.vertical, MiloTheme.Space.one)
                            .background(MiloTheme.surfaceRaised, in: Capsule())
                        }

                        HStack(spacing: MiloTheme.Space.three) {
                            Image(systemName: routineSymbol(routine.icon))
                                .font(.system(size: 17, weight: .medium))
                                .foregroundStyle(MiloTheme.foreground2)
                                .frame(width: 36, height: 36)
                                .background(MiloTheme.surfaceRaised, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md))

                            Text(routine.label)
                                .font(MiloTheme.Text.title)
                                .foregroundStyle(MiloTheme.foreground)
                                .fixedSize(horizontal: false, vertical: true)
                        }

                        if !routine.prompt.isEmpty && routine.name != nil {
                            VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                                Text("Instruction")
                                    .font(MiloTheme.Text.meta.weight(.semibold))
                                    .foregroundStyle(MiloTheme.muted)

                                Button {
                                    withAnimation(.easeInOut(duration: 0.22)) { promptOpen.toggle() }
                                } label: {
                                    Text(routine.prompt)
                                        .font(MiloTheme.Text.base)
                                        .foregroundStyle(MiloTheme.foreground2)
                                        .lineLimit(promptOpen ? nil : 3)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .contentShape(Rectangle())
                                }
                                .buttonStyle(PressableStyle())
                                .accessibilityLabel(promptOpen ? "Show less of the instruction" : "Read the whole instruction")
                            }
                            .padding(MiloTheme.Space.three)
                            .background(MiloTheme.surfaceRaised, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(MiloTheme.Space.five)
                    .background(MiloTheme.surface, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.lg))

                    // When it runs and what it last did: the two facts, side by side.
                    HStack(spacing: MiloTheme.Space.two) {
                        factCard(
                            "Schedule",
                            routine.whenLabel,
                            icon: "calendar",
                            iconTone: MiloTheme.accent
                        )
                        factCard(
                            routine.finished ? "State" : routine.lastRunAt != nil ? "Last run" : "Next run",
                            routine.finished ? "Finished" : routine.lastRunAt != nil ? RoutineWording.lastRun(routine) : (routine.enabled ? RoutineWording.nextRun(routine) : "Paused"),
                            icon: "clock",
                            iconTone: routine.failed ? MiloTheme.danger : (routine.enabled ? MiloTheme.success : MiloTheme.warning),
                            failed: routine.failed
                        )
                    }

                    // What it may do with nobody there to ask — the same note the list draws
                    // for the reminders it cannot send.
                    if !routine.allow.isEmpty {
                        Label("May use \(routine.allow.joined(separator: ", ")) while unattended", systemImage: "shield")
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.muted)
                            .padding(MiloTheme.Space.four)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(MiloTheme.surfaceWarm, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.lg))
                    }

                    // Whether a run may answer nothing, in the daemon's words.
                    if let silent = routine.silentLabel {
                        Label(silent, systemImage: "bell.slash")
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.muted)
                            .padding(MiloTheme.Space.four)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(MiloTheme.surfaceWarm, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.lg))
                    }
                } else {
                    Text("This routine is gone.")
                        .font(MiloTheme.Text.base)
                        .foregroundStyle(MiloTheme.muted)
                        .padding(MiloTheme.Space.four)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(MiloTheme.surface, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.lg))
                }

                // The runs it has made, newest first. A tap reads one in the drawer — the
                // same container a changed file's hunks rise in (`DetailSheet`) — rather than
                // opening it under its own row: a run is a whole thread of words, and the
                // page it is listed on is no place for one.
                VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                    Text(total > 0 ? "Runs · \(total)" : "Runs")
                        .font(MiloTheme.Text.title)
                        .foregroundStyle(MiloTheme.foreground)

                    if let runsError, !(runsErrorIsConnection && model.connectionLine != nil) {
                        VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                            Text(runsError)
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.danger)
                            Button("Try again") { Task { await loadRuns(reset: true) } }
                                .buttonStyle(.glass)
                        }
                        .padding(MiloTheme.Space.four)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(MiloTheme.surface, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.lg))
                    } else if runs.isEmpty {
                        VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                            Label("No runs yet", systemImage: "clock")
                                .font(MiloTheme.Text.body.weight(.medium))
                                .foregroundStyle(MiloTheme.foreground)
                            Text("Your routine’s results will appear here after it runs.")
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.muted)
                        }
                        .padding(MiloTheme.Space.four)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(MiloTheme.surface, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.lg))
                    } else {
                        VStack(spacing: MiloTheme.Space.two) {
                            ForEach(Array(runs.enumerated()), id: \.element.id) { index, entry in
                                let name = runName(index: index)
                                let preview = feed.first(where: { $0.runId == entry.id })?.answer
                                RunRow(
                                    name: name,
                                    at: entry.at,
                                    isLatest: index == 0,
                                    failed: index == 0 && (routine?.failed ?? false),
                                    preview: preview
                                ) {
                                    reading = ReadingRun(run: entry, name: name)
                                }
                            }
                            if runs.count < total {
                                Button("Show more") { Task { await loadRuns(reset: false) } }
                                    .font(MiloTheme.Text.small)
                                    .buttonStyle(.glass)
                            }
                        }
                    }
                }
            }
            .padding(.horizontal, MiloTheme.margin)
            .padding(.top, MiloTheme.Space.four)
            .padding(.bottom, MiloTheme.Space.six + 56)
            .frame(maxWidth: 620)
            .frame(maxWidth: .infinity)
        }
        .miloWallpaperBackground()
        .navigationTitle(routine?.label ?? "Routine")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                if let routine {
                    Menu {
                        menuItem("Edit", "pencil") {
                            editing = true
                        }
                        menuItem("Run now", "play.fill") {
                            Task { await runNow(routine) }
                        }
                        if !routine.finished {
                            menuItem(routine.enabled ? "Pause" : "Resume", routine.enabled ? "pause.fill" : "play.circle.fill") {
                                Task { await model.setRoutineEnabled(routine.id, enabled: !routine.enabled) }
                            }
                        }
                        Button(role: .destructive) {
                            confirmRemove = true
                        } label: {
                            Label("Remove", systemImage: "trash")
                        }
                        .tint(Color(.systemRed))
                    } label: {
                        Image(systemName: "ellipsis")
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(MiloTheme.foreground)
                            .frame(width: 32, height: 32)
                            .contentShape(Circle())
                    }
                    .tint(MiloTheme.foreground)
                    .accessibilityLabel("Routine options")
                }
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let routine {
                HStack(spacing: MiloTheme.Space.two) {
                    Button {
                        Task { await runNow(routine) }
                    } label: {
                        HStack(spacing: MiloTheme.Space.two) {
                            if working {
                                ProgressView()
                                    .controlSize(.small)
                                    .tint(MiloTheme.successOn)
                            } else {
                                Image(systemName: "play.fill")
                                    .font(.system(size: 14, weight: .semibold))
                            }
                            Text(working ? "Running…" : "Run now")
                                .font(MiloTheme.Text.base.weight(.semibold))
                        }
                        .foregroundStyle(MiloTheme.successOn)
                        .frame(maxWidth: .infinity)
                        .frame(height: 50)
                        .contentShape(Capsule())
                    }
                    .disabled(working)
                    .buttonStyle(PressableStyle())
                    .glassEffect(.regular.tint(MiloTheme.success.opacity(0.32)).interactive(), in: Capsule())

                    if !routine.finished {
                        let pauseTone = routine.enabled ? MiloTheme.warning : MiloTheme.foreground
                        Button {
                            Task { await model.setRoutineEnabled(routine.id, enabled: !routine.enabled) }
                        } label: {
                            HStack(spacing: MiloTheme.Space.two) {
                                Image(systemName: routine.enabled ? "pause.fill" : "play.circle.fill")
                                    .font(.system(size: 15, weight: .semibold))
                                Text(routine.enabled ? "Pause" : "Resume")
                                    .font(MiloTheme.Text.base.weight(.semibold))
                            }
                            .foregroundStyle(pauseTone)
                            .frame(maxWidth: .infinity)
                            .frame(height: 50)
                            .contentShape(Capsule())
                        }
                        .buttonStyle(PressableStyle())
                        .glassEffect(.regular.tint(pauseTone.opacity(0.24)).interactive(), in: Capsule())
                    }
                }
                .padding(.horizontal, MiloTheme.margin)
                .padding(.top, MiloTheme.Space.two)
                .padding(.bottom, MiloTheme.Space.two)
                .background(.ultraThinMaterial.opacity(0.85))
            }
        }
        .confirmationDialog(
            "Remove the routine “\(routine?.label ?? "")”?",
            isPresented: $confirmRemove,
            titleVisibility: .visible
        ) {
            Button("Remove", role: .destructive) {
                Task {
                    await model.removeRoutine(routineId)
                    dismiss()
                }
            }
        }
        .task { await loadRuns(reset: true) }
        .onChange(of: model.onlineEpoch) { _, _ in
            if runs.isEmpty || runsError != nil {
                Task { await loadRuns(reset: true) }
            }
        }
        // The run itself, risen from the bottom of the screen: the same container a changed
        // file's hunks use (see `DetailSheet`).
        .sheet(item: $reading) { open in
            RunDetail(run: open.run, name: open.name)
        }
        .sheet(isPresented: $editing) {
            if let routine {
                EditRoutine(routine: routine)
            }
        }
    }

    private func factCard(_ label: String, _ value: String, icon: String, iconTone: Color = MiloTheme.muted, failed: Bool = false) -> some View {
        VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
            HStack(spacing: MiloTheme.Space.two) {
                Image(systemName: icon)
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(iconTone)
                Text(label)
                    .font(MiloTheme.Text.meta.weight(.medium))
                    .foregroundStyle(MiloTheme.muted)
            }
            Text(value)
                .font(MiloTheme.Text.base.weight(.semibold))
                .foregroundStyle(failed ? MiloTheme.danger : MiloTheme.foreground)
                .lineLimit(2)
                .minimumScaleFactor(0.85)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .padding(MiloTheme.Space.four)
        .miloGlassCard()
    }

    private func loadRuns(reset: Bool) async {
        runsError = nil
        runsErrorIsConnection = false
        async let runsTask: RoutineRuns = model.routineRuns(routineId, offset: reset ? 0 : runs.count, limit: Self.page)
        async let feedTask: [RoutineFeedEntry] = (try? await model.routineFeed()) ?? []
        do {
            let page = try await runsTask
            runs = reset ? page.runs : runs + page.runs
            total = page.total
            feed = await feedTask
        } catch is CancellationError {
            return
        } catch {
            if model.consumeConnectionError(error) {
                runsError = nil
                runsErrorIsConnection = false
            } else {
                runsErrorIsConnection = AppModel.isConnectionError(error)
                runsError = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            }
        }
    }

    /// What a run is called where it is listed and where it is read: the newest is the latest
    /// run, and every other is counted from the routine's first.
    private func runName(index: Int) -> String {
        index == 0 ? "Latest run" : "Run \(total - index)"
    }

    /// Opens the drawer on one of the runs the list is showing, by id: the one just fired.
    /// A run the list has not caught up with opens nothing — there is no row for it to have
    /// been read from.
    private func read(_ id: String?) {
        guard let id, let index = runs.firstIndex(where: { $0.id == id }) else { return }
        reading = ReadingRun(run: runs[index], name: runName(index: index))
    }

    /// Fires it now and reads the run it made — one way to see what a run said.
    private func runNow(_ routine: RoutineSummary) async {
        working = true
        defer { working = false }
        guard let result = await model.runRoutine(routine.id) else { return }
        await loadRuns(reset: true)
        read(result.runId)
    }
}

// MARK: - One run

/// One run as the drawer reads it: the run itself, and what the row it came from called it,
/// so the two cannot disagree about which run is open.
private struct ReadingRun: Identifiable {
    let run: RoutineRun
    /// The words its row carries — "Latest run", or the run's number.
    let name: String

    var id: String { run.id }
}

/// One run as the list draws it: which run it is and when it happened. A tap reads it in the
/// drawer, where a whole thread of words has the room to itself — and the row, being the
/// control, wears no glyph of its own.
private struct RunRow: View {
    let name: String
    let at: Double
    let isLatest: Bool
    let failed: Bool
    let preview: String?
    let onOpen: () -> Void

    var body: some View {
        Button(action: onOpen) {
            VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
                HStack(spacing: MiloTheme.Space.two) {
                    Circle()
                        .fill(failed ? MiloTheme.danger : (isLatest ? MiloTheme.success : MiloTheme.muted2))
                        .frame(width: 8, height: 8)
                    Text(name)
                        .font(MiloTheme.Text.body.weight(isLatest ? .semibold : .medium))
                        .foregroundStyle(MiloTheme.foreground)
                    Spacer(minLength: MiloTheme.Space.two)
                    Text(RelativeTime.when(at))
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.muted)
                }
                if let preview, !preview.isEmpty {
                    Text(preview)
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.foreground2)
                        .lineLimit(2)
                        .padding(.leading, MiloTheme.Space.two + 8)
                }
            }
            .padding(MiloTheme.Space.four)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(MiloTheme.surface, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.lg))
            .contentShape(RoundedRectangle(cornerRadius: MiloTheme.Radius.lg))
        }
        .buttonStyle(PressableStyle())
    }
}

/**
 One run, risen from the bottom of the screen: which run it is and when, then what it said,
 drawn as the chat draws a thread.

 The words are not in the page's own list — that holds the runs' summaries — so they are read
 from the daemon as the drawer opens, and the drawer says it is reading them rather than
 standing there empty.
 */
struct RunDetail: View {
    let run: RoutineRun
    /// What the drawer calls it, in the words the row it came from carried.
    let name: String

    @Environment(AppModel.self) private var model
    @State private var thread: [AppModel.Message]?
    @State private var error: String?
    @State private var errorIsConnection = false

    var body: some View {
        DetailSheet {
            VStack(alignment: .leading, spacing: MiloTheme.Space.four) {
                HStack(spacing: MiloTheme.Space.two) {
                    Text(name)
                        .font(MiloTheme.Text.body.weight(.semibold))
                        .foregroundStyle(MiloTheme.foreground)
                    Spacer(minLength: MiloTheme.Space.two)
                    Text(RelativeTime.when(run.at))
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.muted)
                }

                if let error, !(errorIsConnection && model.connectionLine != nil) {
                    Text(error)
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.danger)
                } else if let thread {
                    if thread.isEmpty {
                        Text("No run transcript is stored for this run.")
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.muted)
                    } else {
                        VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                            ForEach(Array(thread.enumerated()), id: \.element.id) { index, message in
                                MessageRow(
                                    message: message,
                                    turn: index + 1,
                                    regenerate: nil,
                                    onQuote: { _ in },
                                    onEdit: { _, _ in },
                                    readOnly: true
                                )
                            }
                        }
                    }
                } else {
                    HStack(spacing: MiloTheme.Space.two) {
                        ProgressView().controlSize(.small)
                        Text("Reading this run…")
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.muted)
                    }
                }
            }
        }
        .task { await read() }
        .onChange(of: model.onlineEpoch) { _, _ in
            if thread == nil || error != nil {
                Task { await read() }
            }
        }
    }

    private func read() async {
        do {
            let transcript = try await model.routineTranscript(run.id)
            thread = transcript.map {
                AppModel.Message(
                    isUser: $0.role == "user",
                    parts: $0.parts,
                    attachments: $0.attachments ?? [],
                    streaming: false,
                    thought: $0.thoughtMs.map { $0 / 1000 },
                    raw: $0.raw,
                    rawNoOutput: $0.rawNoOutput
                )
            }
            error = nil
            errorIsConnection = false
        } catch is CancellationError {
            return
        } catch {
            if model.consumeConnectionError(error) {
                self.error = nil
                self.errorIsConnection = false
            } else {
                self.errorIsConnection = AppModel.isConnectionError(error)
                self.error = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            }
        }
    }
}

// MARK: - A new routine

private struct NewRoutine: View {
    let account: Account

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss
    @State private var ask = ""
    @State private var destination: Destination = .chat
    @State private var typedChatId = ""
    /// Where the creation turn starts in the chat's transcript; nil until asked.
    @State private var createdFrom: Int?
    @FocusState private var asking: Bool

    private struct Starter: Identifiable {
        let icon: String
        let title: String
        let detail: String
        let prompt: String
        var id: String { title }

        static let all: [Starter] = [
            Starter(
                icon: "envelope",
                title: "Morning inbox brief",
                detail: "Summarize unread mail every weekday morning",
                prompt: "Every weekday at 8am, check my inbox and summarize anything that needs a reply."
            ),
            Starter(
                icon: "arrow.triangle.branch",
                title: "Daily repo digest",
                detail: "Check what changed in the repository each evening",
                prompt: "Every weekday at 6pm, look at the repo and summarize what moved today."
            ),
            Starter(
                icon: "checklist",
                title: "Weekly open tasks",
                detail: "Review open task lists every Monday morning",
                prompt: "Every Monday at 9am, go through my task lists and shape a plan for the week."
            ),
        ]
    }

    private enum Destination: String, CaseIterable, Identifiable {
        case chat, telegram, discord, screenOnly
        var id: String { rawValue }
        var label: String {
            switch self {
            case .chat: return "This chat"
            case .telegram: return "Telegram"
            case .discord: return "Discord"
            case .screenOnly: return "Routines screen only"
            }
        }
        var symbol: String {
            switch self {
            case .chat: return "bubble.left"
            case .telegram: return "paperplane"
            case .discord: return "number"
            case .screenOnly: return "clock"
            }
        }
        var note: String {
            switch self {
            case .chat: return "This phone’s chat."
            case .telegram, .discord: return "The chat or channel to post into."
            case .screenOnly: return "Kept on the Routines screen — no chat."
            }
        }
        var needsChatId: Bool { self == .telegram || self == .discord }
    }

    private var canCreate: Bool {
        !ask.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !model.busy
            && model.connection == .online
            && (!destination.needsChatId || !typedChatId.trimmingCharacters(in: .whitespaces).isEmpty)
    }

    /// What has been asked here and answered here: nothing until the first ask.
    private var thread: [AppModel.Message] {
        guard let createdFrom, createdFrom <= model.messages.count else { return [] }
        return Array(model.messages[createdFrom...])
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: MiloTheme.Space.six) {
                header

                VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                    Text("What should Milo do, and when?")
                        .font(MiloTheme.Text.base.weight(.semibold))
                        .foregroundStyle(MiloTheme.foreground)

                    TextField(
                        "Every weekday at 8, look at the repo and tell me what moved.",
                        text: $ask,
                        axis: .vertical
                    )
                    .lineLimit(4...8)
                    .focused($asking)
                    .font(MiloTheme.Text.body)
                    .foregroundStyle(MiloTheme.foreground)
                    .padding(MiloTheme.Space.four)
                    .frame(maxWidth: .infinity, minHeight: 112, alignment: .topLeading)
                    .miloGlassCard()
                    .contentShape(RoundedRectangle(cornerRadius: MiloTheme.Radius.lg))
                    .onTapGesture { asking = true }

                    if createdFrom == nil {
                        VStack(spacing: MiloTheme.Space.two) {
                            ForEach(Starter.all) { starter in
                                Button {
                                    ask = starter.prompt
                                    asking = true
                                } label: {
                                    HStack(spacing: MiloTheme.Space.three) {
                                        Image(systemName: starter.icon)
                                            .font(.system(size: 15, weight: .medium))
                                            .foregroundStyle(MiloTheme.accent)
                                            .frame(width: 24, alignment: .center)
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(starter.title)
                                                .font(MiloTheme.Text.base.weight(.medium))
                                                .foregroundStyle(MiloTheme.foreground)
                                            Text(starter.detail)
                                                .font(MiloTheme.Text.meta)
                                                .foregroundStyle(MiloTheme.muted)
                                        }
                                        Spacer(minLength: MiloTheme.Space.two)
                                    }
                                    .padding(.horizontal, MiloTheme.Space.four)
                                    .padding(.vertical, MiloTheme.Space.three)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .miloGlassCard(radius: MiloTheme.Radius.md, interactive: true)
                                    .contentShape(RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                                }
                                .buttonStyle(PressableStyle())
                            }
                        }
                    }
                }

                VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                    Text("Delivery destination")
                        .font(MiloTheme.Text.base.weight(.semibold))
                        .foregroundStyle(MiloTheme.foreground)

                    VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                        HStack(spacing: MiloTheme.Space.three) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Service")
                                    .font(MiloTheme.Text.base.weight(.medium))
                                    .foregroundStyle(MiloTheme.foreground)
                                Text(destination.note)
                                    .font(MiloTheme.Text.meta)
                                    .foregroundStyle(MiloTheme.muted)
                            }
                            Spacer(minLength: MiloTheme.Space.two)
                            Menu {
                                ForEach(Destination.allCases) { choice in
                                    menuItem(choice.label, choice.symbol) {
                                        destination = choice
                                    }
                                }
                            } label: {
                                HStack(spacing: MiloTheme.Space.two) {
                                    Text(destination.label)
                                        .font(MiloTheme.Text.small.weight(.semibold))
                                        .foregroundStyle(MiloTheme.foreground)
                                        .lineLimit(1)
                                    Image(systemName: "chevron.up.chevron.down")
                                        .font(.system(size: 11, weight: .semibold))
                                        .foregroundStyle(MiloTheme.muted)
                                }
                                .padding(.horizontal, MiloTheme.Space.three)
                                .padding(.vertical, MiloTheme.Space.two)
                                .background(MiloTheme.surfaceWarm, in: Capsule())
                                .contentShape(Capsule())
                            }
                            .buttonStyle(PressableStyle())
                        }

                        if destination.needsChatId {
                            TextField("a chat or channel id", text: $typedChatId)
                                .autocorrectionDisabled()
                                .textInputAutocapitalization(.never)
                                .font(MiloTheme.Text.base)
                                .foregroundStyle(MiloTheme.foreground)
                                .padding(.horizontal, MiloTheme.Space.four)
                                .padding(.vertical, MiloTheme.Space.three)
                                .background(MiloTheme.surfaceWarm, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                        }
                    }
                    .padding(MiloTheme.Space.four)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .miloGlassCard()
                }

                if !thread.isEmpty {
                    VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Routine setup")
                                .font(MiloTheme.Text.title)
                                .foregroundStyle(MiloTheme.foreground)
                            Text("Milo’s questions and confirmation appear here.")
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.muted)
                        }

                        VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                            ForEach(Array(thread.enumerated()), id: \.element.id) { index, message in
                                MessageRow(
                                    message: message,
                                    turn: index + 1,
                                    regenerate: nil,
                                    onQuote: { _ in },
                                    onEdit: { _, _ in },
                                    readOnly: true
                                )
                            }
                            if let pending = model.pending {
                                PermissionBar(pending: pending)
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
            VStack(spacing: MiloTheme.Space.two) {
                ConnectionPill()
                Button(action: create) {
                    HStack(spacing: MiloTheme.Space.two) {
                        if model.busy {
                            ProgressView()
                                .controlSize(.small)
                                .tint(MiloTheme.accentOn)
                        } else {
                            Image(systemName: "plus")
                                .font(.system(size: 16, weight: .semibold))
                        }
                        Text(model.busy ? "Milo is on it…" : "Create routine")
                            .font(MiloTheme.Text.base.weight(.semibold))
                    }
                    .foregroundStyle(MiloTheme.accentOn)
                    .frame(maxWidth: .infinity)
                    .frame(height: 52)
                    .background(MiloTheme.accent, in: Capsule())
                }
                .buttonStyle(PressableStyle())
                .disabled(!canCreate)
                .opacity(canCreate ? 1 : 0.45)
                .glassEffect(.regular.tint(MiloTheme.accent).interactive(), in: Capsule())
            }
            .padding(.horizontal, MiloTheme.margin)
            .padding(.top, MiloTheme.Space.two)
            .padding(.bottom, MiloTheme.Space.two)
        }
        .presentationDetents([.fraction(0.9), .large])
        .presentationDragIndicator(.visible)
        .presentationBackground(MiloTheme.background)
    }

    private var header: some View {
        HStack(alignment: .top, spacing: MiloTheme.Space.three) {
            VStack(alignment: .leading, spacing: MiloTheme.Space.one) {
                Text("New routine")
                    .font(MiloTheme.Text.title)
                    .foregroundStyle(MiloTheme.foreground)
                Text("Describe the task and schedule. Milo will turn your request into a routine.")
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
    }

    private func create() {
        let text = ask.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        asking = false
        // Taken before the turn starts: everything from here on is this ask and Milo's
        // answer, so the wait and the permission prompt stay beside it.
        if createdFrom == nil { createdFrom = model.messages.count }
        // The destination is pinned on the turn, so a routine named for Telegram is made
        // for Telegram even though the chat it was asked in is this one.
        if model.send(text, target: SendTarget(gateway: gateway, chatId: destinationChatId)) {
            ask = ""
        }
    }

    private var gateway: SendTarget.Gateway {
        switch destination {
        case .chat: return .web
        case .telegram: return .telegram
        case .discord: return .discord
        case .screenOnly: return .none
        }
    }

    /// The chat to post into. The bot gateways take the id that was typed; this chat and
    /// the Routines screen carry this phone's own chat, the way the browser does.
    private var destinationChatId: String {
        destination.needsChatId ? typedChatId.trimmingCharacters(in: .whitespaces) : account.chatId
    }
}

// MARK: - Wording

/// How a routine reads on a row and on its page, from the daemon's own labels and times.
private func routineSymbol(_ icon: String?) -> String {
    guard let icon, ProjectMark.choices.contains(where: { $0.id == icon }) else { return "repeat" }
    return ProjectMark.symbol(icon)
}

private struct EditRoutine: View {
    let routine: RoutineSummary

    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    @State private var name: String
    @State private var icon: String
    @State private var prompt: String
    @State private var scheduleKind: String
    @State private var every: String
    @State private var at: String
    @State private var days: Set<Int>
    @State private var dayOfMonth: String
    @State private var gateway: String
    @State private var chatId: String
    @State private var silent: Bool
    @State private var saving = false
    @State private var error: String?

    private static let weekdayCodes = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"]
    private static let weekdayLabels = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]

    init(routine: RoutineSummary) {
        self.routine = routine
        _name = State(initialValue: routine.name ?? "")
        _icon = State(initialValue: routine.icon ?? "")
        _prompt = State(initialValue: routine.prompt)

        let when = routine.when
        _scheduleKind = State(initialValue: when?.kind == "at" ? "at" : "every")
        _every = State(initialValue: Self.formatEvery(when))
        _at = State(initialValue: when?.time ?? "08:00")
        _days = State(initialValue: Set(when?.days ?? []))
        _dayOfMonth = State(initialValue: when?.dayOfMonth?.map(String.init).joined(separator: ", ") ?? "")

        let gw = routine.target?.gateway ?? "none"
        _gateway = State(initialValue: gw)
        _chatId = State(initialValue: routine.target?.chatId ?? "")
        _silent = State(initialValue: (routine.silent ?? false) || routine.silentLabel != nil)
    }

    private static func formatEvery(_ when: RoutineWhenSpec?) -> String {
        guard let when, when.kind == "every", let minutes = when.minutes, minutes > 0 else { return "1h" }
        if minutes < 1 { return "\(max(1, Int((minutes * 60).rounded())))s" }
        let whole = Int(minutes)
        if Double(whole) == minutes {
            if whole % 1440 == 0 { return "\(whole / 1440)d" }
            if whole % 60 == 0 { return "\(whole / 60)h" }
            return "\(whole)m"
        }
        return "\(minutes)m"
    }

    var body: some View {
        NavigationStack {
            Form {
                if let error {
                    Section {
                        Text(error)
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.danger)
                    }
                }

                Section("Name") {
                    TextField("Short title", text: $name)
                }

                Section("Icon") {
                    LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 8), count: 6), spacing: 8) {
                        ForEach(ProjectMark.choices) { choice in
                            iconChoiceButton(choice)
                        }
                    }
                    .padding(.vertical, 4)

                    if !icon.isEmpty {
                        Button("Use default icon") { icon = "" }
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.muted)
                    }
                }

                Section("Instruction") {
                    TextField("What Milo should do", text: $prompt, axis: .vertical)
                        .lineLimit(3...8)
                }

                Section("Schedule") {
                    Picker("Type", selection: $scheduleKind) {
                        Text("Interval").tag("every")
                        Text("Clock time").tag("at")
                    }
                    .pickerStyle(.segmented)

                    if scheduleKind == "every" {
                        TextField("e.g. 30m, 2h, 1d", text: $every)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    } else {
                        TextField("Time (HH:MM)", text: $at)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()

                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                ForEach(0..<7, id: \.self) { index in
                                    let active = days.contains(index)
                                    Button {
                                        dayOfMonth = ""
                                        if active { days.remove(index) } else { days.insert(index) }
                                    } label: {
                                        Text(Self.weekdayLabels[index])
                                            .font(MiloTheme.Text.meta.weight(active ? .semibold : .medium))
                                            .foregroundStyle(active ? MiloTheme.accent : MiloTheme.foreground2)
                                            .padding(.horizontal, 10)
                                            .padding(.vertical, 6)
                                            .background(
                                                active ? MiloTheme.accent.opacity(0.16) : MiloTheme.surfaceRaised,
                                                in: Capsule()
                                            )
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }

                        TextField("Days of month (e.g. 1, 15)", text: $dayOfMonth)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .onChange(of: dayOfMonth) { _, next in
                                if !next.trimmingCharacters(in: .whitespaces).isEmpty {
                                    days.removeAll()
                                }
                            }
                    }
                }

                Section("Delivery") {
                    Picker("Service", selection: $gateway) {
                        Text("This chat").tag("web")
                        Text("Telegram").tag("telegram")
                        Text("Discord").tag("discord")
                        Text("Routines screen only").tag("none")
                    }
                    if gateway == "telegram" || gateway == "discord" {
                        TextField("Chat id", text: $chatId)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    }
                }

                Section {
                    Toggle("Stay silent when there is nothing to report", isOn: $silent)
                }
            }
            .navigationTitle("Edit routine")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(saving ? "Saving…" : "Save") {
                        Task { await save() }
                    }
                    .disabled(saving || prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
    }

    private func iconChoiceButton(_ choice: ProjectMark.Choice) -> some View {
        let selected = icon == choice.id
        return Button {
            icon = selected ? "" : choice.id
        } label: {
            Image(systemName: choice.symbol)
                .font(.system(size: 16, weight: .medium))
                .foregroundStyle(selected ? MiloTheme.accent : MiloTheme.foreground2)
                .frame(maxWidth: .infinity)
                .frame(height: 36)
                .background(
                    selected ? MiloTheme.accent.opacity(0.16) : MiloTheme.surfaceRaised,
                    in: RoundedRectangle(cornerRadius: MiloTheme.Radius.sm)
                )
        }
        .buttonStyle(.plain)
        .accessibilityLabel(choice.label)
    }

    private func save() async {
        let trimmedPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedPrompt.isEmpty else {
            error = "A prompt is required."
            return
        }
        error = nil
        saving = true
        defer { saving = false }

        let targetSpec: RoutineTargetSpec
        if gateway == "none" {
            targetSpec = RoutineTargetSpec(gateway: "none", chatId: nil)
        } else if gateway == "web" {
            let resolvedChat = chatId.trimmingCharacters(in: .whitespacesAndNewlines)
            let fallbackChat = (routine.target?.gateway == "web" ? routine.target?.chatId : nil) ?? ""
            targetSpec = RoutineTargetSpec(gateway: "web", chatId: resolvedChat.isEmpty ? fallbackChat : resolvedChat)
        } else {
            targetSpec = RoutineTargetSpec(gateway: gateway, chatId: chatId.trimmingCharacters(in: .whitespacesAndNewlines))
        }

        let monthDays = dayOfMonth
            .split(separator: ",")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        let months = routine.when?.month?.map(String.init)

        let update = RoutineUpdate(
            id: routine.id,
            name: name.trimmingCharacters(in: .whitespacesAndNewlines),
            icon: icon,
            prompt: trimmedPrompt,
            every: scheduleKind == "every" ? every.trimmingCharacters(in: .whitespacesAndNewlines) : nil,
            at: scheduleKind == "at" ? at.trimmingCharacters(in: .whitespacesAndNewlines) : nil,
            days: scheduleKind == "at" && monthDays.isEmpty && !days.isEmpty ? days.sorted().map { Self.weekdayCodes[$0] } : nil,
            dayOfMonth: scheduleKind == "at" && !monthDays.isEmpty ? monthDays : nil,
            month: scheduleKind == "at" && !(months?.isEmpty ?? true) ? months : nil,
            target: targetSpec,
            silent: silent
        )

        if let failure = await model.updateRoutine(update) {
            error = failure
        } else {
            dismiss()
        }
    }
}

private enum RoutineWording {
    /// What the state cell is labelled: a word is a status, a time is a run.
    static func stateLabel(_ routine: RoutineSummary) -> String {
        if routine.finished { return "Status" }
        if routine.lastRunAt != nil { return "Last run" }
        return routine.enabled ? "Next run" : "Status"
    }

    /// How a routine reads as a state: a failure first, then the two words that mean not
    /// running — finished, which its own ceiling did, and paused, which the person did.
    static func state(_ routine: RoutineSummary) -> String {
        if routine.failed { return "Failed" }
        if routine.finished { return "Finished" }
        if !routine.enabled { return "Paused" }
        if let last = routine.lastRunAt { return RelativeTime.when(last) }
        if let next = routine.nextRunAt { return RelativeTime.ahead(next) }
        return "Enabled"
    }

    static func lastRun(_ routine: RoutineSummary) -> String {
        let when = routine.lastRunAt.map(RelativeTime.when) ?? "—"
        return routine.failed ? "\(when) · failed" : when
    }

    static func nextRun(_ routine: RoutineSummary) -> String {
        routine.nextRunAt.map(RelativeTime.ahead) ?? "Enabled"
    }
}
