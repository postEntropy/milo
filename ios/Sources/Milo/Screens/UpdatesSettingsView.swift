import SwiftUI
import UIKit

/**
 Self-update screen for Milo on iOS. Mirrors the browser's Updates section using
 the same daemon endpoints, step pipeline, commit list, live build log, reconnect
 handling during service restarts, and rollback flow.
 */
struct UpdatesSettingsView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var overview: UpdateOverview?
    @State private var loading = false
    @State private var checking = false
    @State private var launching = false
    @State private var savingInterval = false
    @State private var reconnecting = false
    @State private var reconnectStartedAt: Date?
    @State private var lastPhase: String?
    @State private var lastNotifiedRunId: String?
    @State private var errorMessage: String?
    @State private var now = Date()
    @State private var progressExpanded = false
    @State private var logExpanded = false
    @State private var copiedValue: String?
    @State private var confirmRebuild = false
    @State private var confirmRollback = false
    @State private var pollTask: Task<Void, Never>?
    @State private var successTrigger = 0
    @State private var failureTrigger = 0
    @State private var checkTrigger = 0
    @State private var completionFlash = false
    @State private var completionRingScale: CGFloat = 1
    @State private var completionRingOpacity: Double = 0
    @State private var runningPulse = false

    private let reconnectWindow: TimeInterval = 90
    private let pollInterval: Duration = .milliseconds(750)
    private let successDisplayMs: Double = 15 * 60 * 1000

    private var run: UpdateProgressSnapshot? { overview?.run }

    private var isRunning: Bool {
        overview?.active == true
            || run?.phase == "running"
            || run?.phase == "restarting"
            || reconnecting
    }

    private var hasIncoming: Bool {
        guard let check = overview?.lastCheck else { return false }
        return !check.upToDate && !check.diverged && check.incoming > 0
    }

    private var isUpToDate: Bool {
        guard let check = overview?.lastCheck else { return false }
        return check.upToDate && !check.diverged
    }

    private var isFinishedSuccess: Bool {
        run?.phase == "succeeded" && !isRunning
    }

    private var isRecentSuccess: Bool {
        guard isFinishedSuccess, let run else { return false }
        let completedAt = run.finishedAt ?? run.startedAt
        return (now.timeIntervalSince1970 * 1000 - completedAt) < successDisplayMs
    }

    private var isFinishedFailed: Bool {
        run?.phase == "failed" && !isRunning
    }

    private var shouldCollapseProgress: Bool {
        isFinishedSuccess
    }

    private var progressFraction: Double {
        if isRunning {
            return max(0.04, Double(run?.percent ?? 4) / 100.0)
        }
        if isFinishedSuccess {
            return 1.0
        }
        if isFinishedFailed {
            return max(0.04, Double(run?.percent ?? 8) / 100.0)
        }
        return 0
    }

    private var elapsedMs: Double {
        guard let run else { return 0 }
        if let duration = run.durationMs, !isRunning {
            return duration
        }
        return max(0, now.timeIntervalSince1970 * 1000 - run.startedAt)
    }

    private var heroTone: HeroTone {
        if reconnecting { return .warn }
        if isRunning { return .running }
        if isFinishedFailed { return .error }
        if hasIncoming { return .ready }
        if isRecentSuccess { return .success }
        if overview?.lastCheck?.diverged == true { return .warn }
        if isUpToDate { return .success }
        if let overview, !overview.canUpdate, overview.disabledReason != nil { return .warn }
        return .neutral
    }

    private enum HeroTone {
        case neutral, ready, running, success, error, warn

        var tint: Color {
            switch self {
            case .neutral: return MiloTheme.accent
            case .ready: return MiloTheme.accent
            case .running: return MiloTheme.accent
            case .success: return MiloTheme.success
            case .error: return MiloTheme.danger
            case .warn: return MiloTheme.warning
            }
        }
    }

    private var heroTitle: String {
        if reconnecting { return "Restarting Milo…" }
        if isRunning, let run {
            return run.mode == "rollback" ? "Rolling back Milo…" : "Updating Milo…"
        }
        if isFinishedFailed, let run {
            return run.mode == "rollback" ? "Rollback failed" : "Update failed"
        }
        if hasIncoming, let check = overview?.lastCheck {
            return "\(check.incoming) new commit\(check.incoming == 1 ? "" : "s") available"
        }
        if isRecentSuccess, let run {
            if run.outcome == "up-to-date" { return "Already up to date" }
            let action = UpdateFormatting.outcomeLabel(run.outcome)
            if let commit = run.toCommit { return "\(action) to \(commit)" }
            return action
        }
        if overview?.lastCheck?.diverged == true { return "Branch has diverged" }
        if isUpToDate { return "Up to date" }
        if let overview, !overview.canUpdate, overview.disabledReason != nil {
            return overview.installed.dirty == true ? "Uncommitted changes" : "Updates unavailable"
        }
        if let version = overview?.installed.version {
            return "Milo \(version)"
        }
        return "Updates"
    }

    private var heroSubtitle: String {
        if reconnecting {
            return "Waiting for the updated server to come back online."
        }
        if isRunning, let run {
            return run.label ?? "Preparing release…"
        }
        if isFinishedFailed, let run {
            return run.error ?? "Open the build log below for details."
        }
        if hasIncoming, let check = overview?.lastCheck {
            let branchSuffix = check.branch.map { " on \($0)" } ?? ""
            return "\(check.currentCommit) → \(check.remoteCommit)\(branchSuffix)"
        }
        if isRecentSuccess, let run {
            if run.restartRequired == true {
                return "Installed on disk. Restart `milo serve` to load the new build."
            }
            if let duration = run.durationMs {
                return "Completed in \(UpdateFormatting.duration(duration))."
            }
            return "Running the latest installed build."
        }
        if let check = overview?.lastCheck, check.diverged {
            return check.disabledReason ?? "Resolve the branches in a terminal before updating."
        }
        if isUpToDate, let check = overview?.lastCheck {
            let branchSuffix = check.branch.map { " on \($0)" } ?? ""
            return "Checked \(relativeWhen(check.checkedAt))\(branchSuffix)"
        }
        if let overview, !overview.canUpdate, let reason = overview.disabledReason {
            return reason
        }
        return "Check GitHub for new commits and updates."
    }

    var body: some View {
        ScrollView {
            VStack(spacing: MiloTheme.Space.four) {
                if let errorMessage, !reconnecting {
                    errorBanner(errorMessage)
                }

                if loading && overview == nil {
                    VStack(spacing: MiloTheme.Space.three) {
                        ProgressView()
                        Text("Reading installation status…")
                            .font(MiloTheme.Text.base)
                            .foregroundStyle(MiloTheme.muted)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 48)
                } else {
                    heroCard

                    if let run, !run.steps.isEmpty {
                        pipelineCard(run)
                            .transition(.opacity.combined(with: .move(edge: .top)))
                    }

                    if hasIncoming, !isRunning, let check = overview?.lastCheck, !check.commits.isEmpty {
                        commitsCard(
                            title: "INCOMING CHANGES",
                            commits: check.commits,
                            incoming: check.incoming,
                            fromCommit: check.currentCommit,
                            toCommit: check.remoteCommit
                        )
                        .transition(.opacity.combined(with: .move(edge: .top)))
                    } else if !hasIncoming, isRecentSuccess, let run, !run.commits.isEmpty {
                        commitsCard(
                            title: "INSTALLED CHANGES",
                            commits: run.commits,
                            incoming: run.incoming,
                            fromCommit: run.fromCommit,
                            toCommit: run.toCommit
                        )
                        .transition(.opacity.combined(with: .move(edge: .top)))
                    }

                    maintenanceCard
                }
            }
            .padding(.horizontal, MiloTheme.Space.four)
            .padding(.vertical, MiloTheme.Space.four)
        }
        .miloWallpaperBackground(grouped: true)
        .navigationTitle("Updates")
        .navigationBarTitleDisplayMode(.inline)
        .refreshable {
            await fetchStatus(fromPoll: false)
        }
        .onChange(of: run?.id) { _, _ in
            progressExpanded = false
        }
        .task {
            loading = overview == nil
            let next = await fetchStatus(fromPoll: false)
            loading = false
            if next?.active == true || next?.run?.phase == "running" || next?.run?.phase == "restarting" {
                startPolling()
            }
        }
        .task(id: isRunning) {
            guard isRunning else { return }
            while !Task.isCancelled {
                now = Date()
                try? await Task.sleep(for: .milliseconds(200))
            }
        }
        .task(id: isRecentSuccess) {
            guard isRecentSuccess else { return }
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(30))
                now = Date()
            }
        }
        .onDisappear {
            pollTask?.cancel()
            pollTask = nil
        }
        .onChange(of: model.updatesTick) { _, _ in
            guard !isRunning else { return }
            Task { await fetchStatus(fromPoll: false) }
        }
        .onChange(of: isRunning) { _, active in
            updateRunningPulse(active)
        }
        .sensoryFeedback(.success, trigger: successTrigger)
        .sensoryFeedback(.error, trigger: failureTrigger)
        .sensoryFeedback(.impact(flexibility: .soft, intensity: 0.5), trigger: checkTrigger)
        .confirmationDialog("Rebuild current commit?", isPresented: $confirmRebuild, titleVisibility: .visible) {
            Button("Rebuild") {
                Task { await startUpdate(force: true) }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Milo will reinstall dependencies, rebuild the server and web UI in a staging worktree, and restart the service when finished.")
        }
        .confirmationDialog("Roll back Milo?", isPresented: $confirmRollback, titleVisibility: .visible) {
            Button("Roll back", role: .destructive) {
                Task { await startRollback() }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            if let target = overview?.rollbackTarget {
                let branch = target.toBranch.map { " on \($0)" } ?? ""
                Text("Restore the previous local release (\(target.toCommit)\(branch)) and restart the service. Your Sessions, memory, and settings stay untouched.")
            } else {
                Text("Restore the previous local release and restart the service.")
            }
        }
    }

    // MARK: - Hero Card

    private var heroCard: some View {
        VStack(alignment: .leading, spacing: MiloTheme.Space.four) {
            HStack(alignment: .center, spacing: MiloTheme.Space.three) {
                markShell

                VStack(alignment: .leading, spacing: 3) {
                    HStack(alignment: .firstTextBaseline, spacing: MiloTheme.Space.two) {
                        Text(heroTitle)
                            .font(MiloTheme.Text.body.weight(.semibold))
                            .foregroundStyle(MiloTheme.foreground)
                            .contentTransition(.opacity)
                        if isRunning {
                            Text("\(Int((progressFraction * 100).rounded()))%")
                                .font(MiloTheme.Text.mono.weight(.semibold))
                                .foregroundStyle(heroTone.tint)
                                .monospacedDigit()
                                .contentTransition(.numericText())
                                .transition(.opacity)
                        }
                    }
                    Text(heroSubtitle)
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.muted)
                        .fixedSize(horizontal: false, vertical: true)
                        .contentTransition(.opacity)
                }
                Spacer(minLength: 0)
            }

            if isRunning || isRecentSuccess || isFinishedFailed {
                UpdateProgressBar(
                    progress: progressFraction,
                    tint: heroTone.tint,
                    animated: isRunning,
                    completionToken: successTrigger,
                    reduceMotion: reduceMotion
                )
                .transition(.opacity.combined(with: .scale(scale: 0.98, anchor: .top)))
            }

            heroActions

            if let overview {
                metaChips(overview)
            }

            if reconnecting {
                HStack(spacing: MiloTheme.Space.two) {
                    ProgressView()
                        .controlSize(.small)
                    Text("Reconnecting while Milo restarts…")
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.foreground2)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, MiloTheme.Space.three)
                .padding(.vertical, MiloTheme.Space.two)
                .background(MiloTheme.surfaceRaised, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.sm, style: .continuous))
            }

            if isFinishedSuccess, run?.restartRequired == true, !reconnecting {
                HStack(spacing: MiloTheme.Space.two) {
                    Image(systemName: "terminal")
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.muted)
                    Text("Milo is not running as a managed service. Restart milo serve to load the new build.")
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.foreground2)
                        .fixedSize(horizontal: false, vertical: true)
                    Spacer(minLength: 0)
                    copyPill("milo serve", label: copiedValue == "milo serve" ? "Copied" : "Copy")
                }
                .padding(.horizontal, MiloTheme.Space.three)
                .padding(.vertical, MiloTheme.Space.two)
                .background(MiloTheme.surfaceRaised, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.sm, style: .continuous))
            }
        }
        .padding(MiloTheme.Space.four)
        .background(cardFill(for: heroTone), in: RoundedRectangle(cornerRadius: MiloTheme.Radius.lg, style: .continuous))
    }

    private var markShell: some View {
        let badgeSize: CGFloat = isRecentSuccess ? 20 : 18
        return ZStack(alignment: .bottomTrailing) {
            ZStack {
                if isRunning && !reduceMotion {
                    RoundedRectangle(cornerRadius: MiloTheme.Radius.md, style: .continuous)
                        .fill(heroTone.tint.opacity(runningPulse ? 0.0 : 0.22))
                        .frame(width: 50, height: 50)
                        .scaleEffect(runningPulse ? 1.32 : 1.0)
                }

                if completionRingOpacity > 0 && !reduceMotion {
                    RoundedRectangle(cornerRadius: MiloTheme.Radius.md, style: .continuous)
                        .fill(MiloTheme.success.opacity(completionRingOpacity * 0.28))
                        .frame(width: 50, height: 50)
                        .scaleEffect(completionRingScale)
                }

                RoundedRectangle(cornerRadius: MiloTheme.Radius.md, style: .continuous)
                    .fill(MiloTheme.surfaceRaised)
                    .frame(width: 50, height: 50)
                    .overlay {
                        MiloMark(size: 26)
                    }
            }

            if isRunning {
                Circle()
                    .fill(heroTone.tint)
                    .frame(width: 18, height: 18)
                    .overlay {
                        ProgressView()
                            .controlSize(.mini)
                            .tint(MiloTheme.accentOn)
                    }
                    .offset(x: 4, y: 4)
                    .transition(.scale.combined(with: .opacity))
            } else if heroTone == .success || heroTone == .ready || heroTone == .error {
                let symbol = heroTone == .success ? "checkmark" : heroTone == .ready ? "arrow.down" : "xmark"
                Circle()
                    .fill(heroTone.tint)
                    .frame(width: badgeSize, height: badgeSize)
                    .overlay {
                        Image(systemName: symbol)
                            .font(.system(size: isRecentSuccess ? 10 : 9, weight: .bold))
                            .foregroundStyle(heroTone == .ready ? MiloTheme.accentOn : Color.white)
                            .symbolEffect(.bounce, value: heroTone == .success ? successTrigger : failureTrigger)
                    }
                    .offset(x: 4, y: 4)
                    .transition(.scale.combined(with: .opacity))
            }
        }
        .onAppear {
            updateRunningPulse(isRunning)
        }
    }

    private var heroActions: some View {
        HStack(spacing: MiloTheme.Space.two) {
            if hasIncoming, !isRunning, let remote = overview?.lastCheck?.remoteCommit {
                Button {
                    Task { await startUpdate(force: false) }
                } label: {
                    Label(launching ? "Starting…" : "Update to \(remote)", systemImage: "arrow.down.circle.fill")
                        .font(MiloTheme.Text.base.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 10)
                        .foregroundStyle(MiloTheme.accentOn)
                        .background(MiloTheme.accent, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(launching || checking || overview?.canUpdate != true || overview?.lastCheck?.canUpdate != true)
                .opacity((launching || checking || overview?.canUpdate != true || overview?.lastCheck?.canUpdate != true) ? 0.5 : 1)
            } else if isFinishedFailed, !isRunning, overview?.canUpdate == true {
                Button {
                    Task { await startUpdate(force: false) }
                } label: {
                    Label(run?.mode == "rollback" ? "Retry rollback" : "Retry update", systemImage: "arrow.clockwise")
                        .font(MiloTheme.Text.base.weight(.semibold))
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 10)
                        .foregroundStyle(MiloTheme.accentOn)
                        .background(MiloTheme.accent, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(launching)
            }

            let isPrimaryCheck = !hasIncoming && !isFinishedFailed && !isRecentSuccess
            Button {
                Task { await checkNow() }
            } label: {
                HStack(spacing: 6) {
                    if checking {
                        ProgressView()
                            .controlSize(.small)
                            .tint(isPrimaryCheck && !isRunning ? MiloTheme.accentOn : MiloTheme.foreground)
                    } else {
                        Image(systemName: "arrow.clockwise")
                    }
                    Text(checking ? "Checking…" : overview?.lastCheck != nil ? "Check again" : "Check for updates")
                }
                .font(MiloTheme.Text.base.weight(.semibold))
                .frame(maxWidth: isPrimaryCheck ? .infinity : nil)
                .padding(.horizontal, MiloTheme.Space.three)
                .padding(.vertical, 10)
                .foregroundStyle(isPrimaryCheck && !isRunning ? MiloTheme.accentOn : MiloTheme.foreground)
                .background(
                    isPrimaryCheck && !isRunning ? MiloTheme.accent : MiloTheme.surfaceRaised,
                    in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md, style: .continuous)
                )
            }
            .buttonStyle(.plain)
            .disabled(checking || launching || isRunning || overview?.installed.isGitRepo != true)
            .opacity((checking || launching || isRunning || overview?.installed.isGitRepo != true) ? 0.55 : 1)
        }
    }

    private func metaChips(_ overview: UpdateOverview) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: MiloTheme.Space.two) {
                chip(text: "v\(overview.installed.version)", mono: true)
                if let commit = overview.installed.commit {
                    copyPill(overview.installed.fullCommit ?? commit, label: copiedValue == (overview.installed.fullCommit ?? commit) ? "Copied" : commit, mono: true)
                }
                if let branch = overview.installed.branch, branch != "HEAD" {
                    chip(text: branch, icon: "arrow.triangle.branch")
                }
                if let date = overview.installed.commitDate {
                    chip(text: String(date.prefix(10)))
                }
                HStack(spacing: 6) {
                    Circle()
                        .fill(overview.service.running ? MiloTheme.success : MiloTheme.muted.opacity(0.55))
                        .frame(width: 7, height: 7)
                    Text(overview.service.label)
                        .font(MiloTheme.Text.small.weight(.medium))
                        .foregroundStyle(overview.service.running ? MiloTheme.foreground : MiloTheme.muted)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(MiloTheme.surfaceRaised, in: Capsule())
            }
        }
    }

    // MARK: - Pipeline Card

    private func pipelineCard(_ run: UpdateProgressSnapshot) -> some View {
        let meta = HStack(spacing: MiloTheme.Space.two) {
            if let from = run.fromCommit, let to = run.toCommit {
                Text(from == to ? to : "\(from) → \(to)")
                    .font(MiloTheme.Text.meta.monospaced())
                    .foregroundStyle(MiloTheme.muted)
            }
            Text(UpdateFormatting.duration(elapsedMs))
                .font(MiloTheme.Text.meta.monospaced())
                .foregroundStyle(MiloTheme.muted)
                .monospacedDigit()
        }

        let bodyContent = VStack(alignment: .leading, spacing: 0) {
            ForEach(Array(run.steps.enumerated()), id: \.element.id) { index, step in
                stepRow(step, isLast: index == run.steps.count - 1)
            }

            if !run.logs.isEmpty {
                Divider()
                    .padding(.vertical, MiloTheme.Space.two)
                DisclosureGroup(isExpanded: $logExpanded) {
                    VStack(alignment: .trailing, spacing: MiloTheme.Space.two) {
                        let joined = run.logs.joined(separator: "\n")
                        Button {
                            copy(joined)
                        } label: {
                            Label(copiedValue == joined ? "Copied" : "Copy log", systemImage: copiedValue == joined ? "checkmark" : "doc.on.doc")
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.muted)
                        }
                        .buttonStyle(.plain)

                        ScrollView {
                            Text(joined)
                                .font(MiloTheme.Text.meta.monospaced())
                                .foregroundStyle(MiloTheme.foreground2)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .textSelection(.enabled)
                                .padding(MiloTheme.Space.three)
                        }
                        .frame(maxHeight: 220)
                        .background(MiloTheme.surfaceWarm, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.sm, style: .continuous))
                    }
                    .padding(.top, MiloTheme.Space.two)
                } label: {
                    HStack {
                        Text("Build log")
                            .font(MiloTheme.Text.base.weight(.medium))
                            .foregroundStyle(MiloTheme.foreground)
                        Spacer()
                        Text("\(run.logs.count) line\(run.logs.count == 1 ? "" : "s")")
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.muted)
                    }
                }
                .tint(MiloTheme.muted)
            }
        }

        return Group {
            if shouldCollapseProgress {
                DisclosureGroup(isExpanded: $progressExpanded) {
                    VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                        bodyContent
                            .padding(.top, MiloTheme.Space.three)
                        if let note = run.notes.last {
                            Text(note)
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.muted)
                        }
                    }
                } label: {
                    HStack(spacing: MiloTheme.Space.two) {
                        Image(systemName: "checkmark.circle.fill")
                            .font(MiloTheme.Text.base)
                            .foregroundStyle(MiloTheme.success)
                            .symbolEffect(.bounce, value: successTrigger)
                        Text(run.mode == "rollback" ? "Last rollback" : "Last update")
                            .font(MiloTheme.Text.base.weight(.medium))
                            .foregroundStyle(MiloTheme.foreground)
                        Spacer()
                        meta
                    }
                }
                .tint(MiloTheme.muted)
                .padding(MiloTheme.Space.four)
                .background(MiloTheme.surface, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.lg, style: .continuous))
            } else {
                VStack(alignment: .leading, spacing: MiloTheme.Space.three) {
                    HStack {
                        Text(run.mode == "rollback" ? "ROLLBACK PROGRESS" : "UPDATE PROGRESS")
                            .font(MiloTheme.Text.meta.weight(.semibold))
                            .foregroundStyle(MiloTheme.muted)
                            .tracking(0.6)
                        Spacer()
                        meta
                    }
                    .padding(.horizontal, MiloTheme.Space.one)

                    bodyContent
                        .padding(MiloTheme.Space.four)
                        .background(MiloTheme.surface, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.lg, style: .continuous))

                    if let note = run.notes.last {
                        Text(note)
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.muted)
                            .padding(.horizontal, MiloTheme.Space.one)
                    }
                }
            }
        }
    }

    private func stepRow(_ step: UpdateStep, isLast: Bool) -> some View {
        let duration: Double? = {
            if let fixed = step.durationMs { return fixed }
            if step.status == "running", let started = step.startedAt {
                return max(0, now.timeIntervalSince1970 * 1000 - started)
            }
            return nil
        }()

        return HStack(alignment: .top, spacing: MiloTheme.Space.three) {
            VStack(spacing: 0) {
                stepMarker(step.status)
                    .frame(width: 20, height: 20)
                if !isLast {
                    Rectangle()
                        .fill(step.status == "done" ? MiloTheme.success.opacity(0.4) : step.status == "running" ? MiloTheme.accent.opacity(0.35) : MiloTheme.borderSoft)
                        .frame(width: 1.5)
                        .frame(minHeight: 16, maxHeight: .infinity)
                }
            }

            VStack(alignment: .leading, spacing: 2) {
                Text(step.label)
                    .font(MiloTheme.Text.base.weight(step.status == "running" || step.status == "failed" ? .semibold : .regular))
                    .foregroundStyle(
                        step.status == "failed" ? MiloTheme.danger
                            : (step.status == "pending" || step.status == "skipped") ? MiloTheme.muted
                            : MiloTheme.foreground
                    )
                if let detail = step.detail, !detail.isEmpty {
                    Text(detail)
                        .font(MiloTheme.Text.small)
                        .foregroundStyle(MiloTheme.muted)
                }
            }
            .padding(.bottom, isLast ? 0 : MiloTheme.Space.three)

            Spacer(minLength: MiloTheme.Space.two)

            if let duration {
                Text(UpdateFormatting.duration(duration))
                    .font(MiloTheme.Text.meta.monospaced())
                    .foregroundStyle(MiloTheme.muted)
                    .monospacedDigit()
                    .padding(.top, 2)
            }
        }
    }

    @ViewBuilder
    private func stepMarker(_ status: String) -> some View {
        switch status {
        case "done":
            Circle()
                .fill(MiloTheme.success.opacity(0.16))
                .frame(width: 18, height: 18)
                .overlay {
                    Image(systemName: "checkmark")
                        .font(.system(size: 9, weight: .bold))
                        .foregroundStyle(MiloTheme.success)
                }
        case "running":
            ProgressView()
                .controlSize(.mini)
                .tint(MiloTheme.accent)
        case "failed":
            Circle()
                .fill(MiloTheme.danger.opacity(0.16))
                .frame(width: 18, height: 18)
                .overlay {
                    Image(systemName: "xmark")
                        .font(.system(size: 9, weight: .bold))
                        .foregroundStyle(MiloTheme.danger)
                }
        case "skipped":
            Capsule()
                .fill(MiloTheme.muted.opacity(0.55))
                .frame(width: 10, height: 2)
        default:
            Circle()
                .fill(MiloTheme.border)
                .frame(width: 8, height: 8)
        }
    }

    // MARK: - Commits Card

    private func commitsCard(
        title: String,
        commits: [UpdateCommit],
        incoming: Int?,
        fromCommit: String?,
        toCommit: String?
    ) -> some View {
        let remaining = incoming.map { max(0, $0 - commits.count) } ?? 0
        return VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
            HStack {
                Text(title)
                    .font(MiloTheme.Text.meta.weight(.semibold))
                    .foregroundStyle(MiloTheme.muted)
                    .tracking(0.6)
                Spacer()
                if let incoming, incoming > 0 {
                    Text("\(incoming) commit\(incoming == 1 ? "" : "s")")
                        .font(MiloTheme.Text.meta)
                        .foregroundStyle(MiloTheme.muted)
                }
                if let from = fromCommit, let to = toCommit, from != to {
                    Text("\(from) → \(to)")
                        .font(MiloTheme.Text.meta.monospaced())
                        .foregroundStyle(MiloTheme.muted)
                }
            }
            .padding(.horizontal, MiloTheme.Space.one)

            VStack(spacing: 0) {
                ForEach(Array(commits.enumerated()), id: \.element.id) { index, commit in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            Text(commit.hash)
                                .font(MiloTheme.Text.meta.monospaced())
                                .foregroundStyle(MiloTheme.muted)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(MiloTheme.surfaceWarm, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.xs, style: .continuous))
                            if let area = commit.area, !area.isEmpty {
                                Text(area)
                                    .font(MiloTheme.Text.meta.weight(.semibold))
                                    .foregroundStyle(MiloTheme.accent)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(MiloTheme.accent.opacity(0.12), in: RoundedRectangle(cornerRadius: MiloTheme.Radius.xs, style: .continuous))
                            }
                            Spacer(minLength: 0)
                        }
                        Text(commit.subject.isEmpty ? "(no subject)" : commit.subject)
                            .font(MiloTheme.Text.base)
                            .foregroundStyle(MiloTheme.foreground)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.horizontal, MiloTheme.Space.four)
                    .padding(.vertical, MiloTheme.Space.three)

                    if index < commits.count - 1 {
                        Divider()
                            .padding(.leading, MiloTheme.Space.four)
                    }
                }
            }
            .background(MiloTheme.surface, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.lg, style: .continuous))

            if remaining > 0 {
                Text("And \(remaining) more commit\(remaining == 1 ? "" : "s").")
                    .font(MiloTheme.Text.small)
                    .foregroundStyle(MiloTheme.muted)
                    .padding(.horizontal, MiloTheme.Space.one)
            }
        }
    }

    // MARK: - Maintenance Card

    private var maintenanceCard: some View {
        VStack(alignment: .leading, spacing: MiloTheme.Space.two) {
            Text("RECOVERY & MAINTENANCE")
                .font(MiloTheme.Text.meta.weight(.semibold))
                .foregroundStyle(MiloTheme.muted)
                .tracking(0.6)
                .padding(.horizontal, MiloTheme.Space.one)

            VStack(spacing: 0) {
                HStack(spacing: MiloTheme.Space.three) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Automatic checks")
                            .font(MiloTheme.Text.base.weight(.medium))
                            .foregroundStyle(overview?.installed.isGitRepo == true ? MiloTheme.foreground : MiloTheme.muted)
                        if let check = overview?.lastCheck {
                            Text("Last checked \(relativeWhen(check.checkedAt)) — fetches commit counts without touching your files.")
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.muted)
                        } else {
                            Text("Fetches commit counts from GitHub without touching your files.")
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.muted)
                        }
                    }
                    Spacer()
                    let currentMinutes = overview?.checkIntervalMinutes ?? 15
                    Menu {
                        ForEach(UpdateFormatting.intervalOptions, id: \.self) { minutes in
                            Button {
                                guard minutes != currentMinutes else { return }
                                Task { await saveCheckInterval(minutes) }
                            } label: {
                                if minutes == currentMinutes {
                                    Label(UpdateFormatting.intervalLabel(minutes), systemImage: "checkmark")
                                } else {
                                    Text(UpdateFormatting.intervalLabel(minutes))
                                }
                            }
                        }
                    } label: {
                        HStack(spacing: 4) {
                            Text(UpdateFormatting.intervalLabel(currentMinutes))
                                .font(MiloTheme.Text.small.weight(.medium))
                            Image(systemName: "chevron.up.chevron.down")
                                .font(.system(size: 10, weight: .semibold))
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .foregroundStyle(overview?.installed.isGitRepo == true ? MiloTheme.foreground : MiloTheme.muted)
                        .background(MiloTheme.surfaceRaised, in: Capsule())
                        .contentShape(Capsule())
                    }
                    .disabled(overview?.installed.isGitRepo != true || savingInterval)
                }
                .padding(MiloTheme.Space.four)

                Divider().padding(.leading, MiloTheme.Space.four)

                HStack(spacing: MiloTheme.Space.three) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Previous release")
                            .font(MiloTheme.Text.base.weight(.medium))
                            .foregroundStyle(overview?.rollbackTarget == nil ? MiloTheme.muted : MiloTheme.foreground)
                        if let target = overview?.rollbackTarget {
                            let branch = target.toBranch.map { " on \($0)" } ?? ""
                            Text("\(target.fromCommit) → \(target.toCommit)\(branch)")
                                .font(MiloTheme.Text.small.monospaced())
                                .foregroundStyle(MiloTheme.muted)
                        } else {
                            Text("No previous local release is saved yet.")
                                .font(MiloTheme.Text.small)
                                .foregroundStyle(MiloTheme.muted)
                        }
                    }
                    Spacer()
                    Button("Roll back") {
                        confirmRollback = true
                    }
                    .font(MiloTheme.Text.small.weight(.medium))
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .foregroundStyle(overview?.canRollback == true ? MiloTheme.danger : MiloTheme.muted)
                    .background(
                        overview?.canRollback == true ? MiloTheme.danger.opacity(0.10) : MiloTheme.surfaceRaised,
                        in: Capsule()
                    )
                    .contentShape(Capsule())
                    .buttonStyle(PressableStyle())
                    .disabled(overview?.canRollback != true || launching || isRunning)
                }
                .padding(MiloTheme.Space.four)

                Divider().padding(.leading, MiloTheme.Space.four)

                HStack(spacing: MiloTheme.Space.three) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Rebuild current commit")
                            .font(MiloTheme.Text.base.weight(.medium))
                            .foregroundStyle(overview?.canUpdate == true ? MiloTheme.foreground : MiloTheme.muted)
                        Text("Reinstall dependencies and rebuild without changing commits.")
                            .font(MiloTheme.Text.small)
                            .foregroundStyle(MiloTheme.muted)
                    }
                    Spacer()
                    Button("Rebuild") {
                        confirmRebuild = true
                    }
                    .font(MiloTheme.Text.small.weight(.medium))
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .foregroundStyle(overview?.canUpdate == true ? MiloTheme.foreground : MiloTheme.muted)
                    .background(MiloTheme.surfaceRaised, in: Capsule())
                    .contentShape(Capsule())
                    .buttonStyle(PressableStyle())
                    .disabled(overview?.canUpdate != true || launching || isRunning)
                }
                .padding(MiloTheme.Space.four)

                if let root = overview?.installed.installRoot, !root.isEmpty {
                    Divider().padding(.leading, MiloTheme.Space.four)
                    HStack(spacing: MiloTheme.Space.three) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("Install folder")
                                .font(MiloTheme.Text.base.weight(.medium))
                                .foregroundStyle(MiloTheme.foreground)
                            Text(root)
                                .font(MiloTheme.Text.meta.monospaced())
                                .foregroundStyle(MiloTheme.muted)
                                .lineLimit(2)
                        }
                        Spacer()
                        copyPill(root, label: copiedValue == root ? "Copied" : "Copy")
                    }
                    .padding(MiloTheme.Space.four)
                }
            }
            .background(MiloTheme.surface, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.lg, style: .continuous))

            Text("Updates build in an isolated Git worktree and keep one previous release locally. Your Sessions, memory, and settings are never modified.")
                .font(MiloTheme.Text.small)
                .foregroundStyle(MiloTheme.muted)
                .padding(.horizontal, MiloTheme.Space.one)
        }
    }

    // MARK: - Helpers

    private func errorBanner(_ text: String) -> some View {
        HStack(spacing: MiloTheme.Space.two) {
            Image(systemName: "exclamationmark.circle.fill")
                .foregroundStyle(MiloTheme.danger)
            Text(text)
                .font(MiloTheme.Text.small)
                .foregroundStyle(MiloTheme.danger)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            Button {
                errorMessage = nil
            } label: {
                Image(systemName: "xmark")
                    .font(MiloTheme.Text.small)
                    .foregroundStyle(MiloTheme.danger)
            }
            .buttonStyle(.plain)
        }
        .padding(MiloTheme.Space.three)
        .background(MiloTheme.danger.opacity(0.1), in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md, style: .continuous))
    }

    private func chip(text: String, icon: String? = nil, mono: Bool = false) -> some View {
        HStack(spacing: 4) {
            if let icon {
                Image(systemName: icon)
                    .font(MiloTheme.Text.meta)
            }
            Text(text)
                .font(mono ? MiloTheme.Text.meta.monospaced() : MiloTheme.Text.small.weight(.medium))
        }
        .foregroundStyle(MiloTheme.foreground2)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(MiloTheme.surfaceRaised, in: Capsule())
    }

    private func copyPill(_ value: String, label: String, mono: Bool = false) -> some View {
        let isCopied = copiedValue == value
        return Button {
            copy(value)
        } label: {
            HStack(spacing: 4) {
                Text(label)
                    .font(mono ? MiloTheme.Text.meta.monospaced() : MiloTheme.Text.small.weight(.medium))
                Image(systemName: isCopied ? "checkmark" : "doc.on.doc")
                    .font(MiloTheme.Text.meta)
            }
            .foregroundStyle(isCopied ? MiloTheme.success : MiloTheme.foreground2)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(isCopied ? MiloTheme.success.opacity(0.14) : MiloTheme.surfaceRaised, in: Capsule())
            .contentShape(Capsule())
        }
        .buttonStyle(PressableStyle())
    }

    private func cardFill(for tone: HeroTone) -> Color {
        switch tone {
        case .neutral, .running: return MiloTheme.surface
        case .ready: return MiloTheme.accent.opacity(0.08)
        case .success:
            if completionFlash { return MiloTheme.success.opacity(0.20) }
            return isRecentSuccess ? MiloTheme.success.opacity(0.11) : MiloTheme.success.opacity(0.08)
        case .error: return MiloTheme.danger.opacity(0.08)
        case .warn: return MiloTheme.warning.opacity(0.09)
        }
    }

    private func updateRunningPulse(_ active: Bool) {
        guard active && !reduceMotion else {
            runningPulse = false
            return
        }
        runningPulse = false
        withAnimation(.easeOut(duration: 1.4).repeatForever(autoreverses: false)) {
            runningPulse = true
        }
    }

    private func triggerCompletionFeedback(for run: UpdateProgressSnapshot) {
        guard run.id != lastNotifiedRunId else { return }
        lastNotifiedRunId = run.id

        if run.phase == "succeeded" {
            successTrigger += 1
            let message: String
            if run.outcome == "up-to-date" {
                message = "Milo is already up to date."
            } else {
                let action = UpdateFormatting.outcomeLabel(run.outcome)
                if run.restartRequired == true {
                    message = "\(action) on disk. Restart milo serve to load it."
                } else if let commit = run.toCommit {
                    message = "\(action) to \(commit)."
                } else {
                    message = "\(action)."
                }
            }
            model.showNote(message, failed: false)

            guard !reduceMotion else { return }
            completionFlash = true
            completionRingScale = 1.0
            completionRingOpacity = 0.85
            withAnimation(.easeOut(duration: 0.85)) {
                completionRingScale = 1.55
                completionRingOpacity = 0
            }
            Task {
                try? await Task.sleep(for: .milliseconds(900))
                withAnimation(.easeOut(duration: 0.55)) {
                    completionFlash = false
                }
            }
        } else if run.phase == "failed" {
            failureTrigger += 1
            let message = run.mode == "rollback" ? "Rollback failed." : "Update failed."
            model.showNote(message, failed: true)
        }
    }

    private func copy(_ value: String) {
        UIPasteboard.general.string = value
        copiedValue = value
        Task {
            try? await Task.sleep(for: .seconds(2))
            if copiedValue == value { copiedValue = nil }
        }
    }

    private func relativeWhen(_ ms: Double) -> String {
        let diff = max(0, Int(Date().timeIntervalSince1970 - ms / 1000))
        if diff < 10 { return "just now" }
        if diff < 60 { return "\(diff)s ago" }
        let mins = diff / 60
        if mins < 60 { return "\(mins)m ago" }
        let hours = mins / 60
        if hours < 24 { return "\(hours)h ago" }
        return Date(timeIntervalSince1970: ms / 1000).formatted(date: .abbreviated, time: .omitted)
    }

    // MARK: - Networking & Polling

    @discardableResult
    private func fetchStatus(fromPoll: Bool) async -> UpdateOverview? {
        do {
            let next = try await model.loadUpdateStatus()
            let wasReconnecting = reconnecting
            let prevPhase = lastPhase
            let nextPhase = next.run?.phase
            let finishedFromActive = (prevPhase == "running" || prevPhase == "restarting" || wasReconnecting)
                && (nextPhase == "succeeded" || nextPhase == "failed")

            let applyState = {
                reconnectStartedAt = nil
                reconnecting = false
                errorMessage = nil
                lastPhase = nextPhase
                overview = next
                if nextPhase == "failed" { logExpanded = true }
            }

            if finishedFromActive && !reduceMotion {
                withAnimation(.spring(response: 0.42, dampingFraction: 0.82)) {
                    applyState()
                }
            } else {
                applyState()
            }

            if finishedFromActive, let finishedRun = next.run {
                triggerCompletionFeedback(for: finishedRun)
                await model.loadSettings()
            }
            return next
        } catch {
            if fromPoll && (lastPhase == "running" || lastPhase == "restarting") {
                let start = reconnectStartedAt ?? Date()
                reconnectStartedAt = start
                if Date().timeIntervalSince(start) < reconnectWindow {
                    reconnecting = true
                    return nil
                }
                reconnecting = false
                errorMessage = "Milo did not come back online within 90 seconds. Check `milo service logs` on the host."
                return nil
            }
            errorMessage = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
            return nil
        }
    }

    private func startPolling() {
        pollTask?.cancel()
        pollTask = Task {
            while !Task.isCancelled {
                try? await Task.sleep(for: pollInterval)
                if Task.isCancelled { break }
                let next = await fetchStatus(fromPoll: true)
                let stillActive: Bool
                if let next {
                    stillActive = next.active || next.run?.phase == "running" || next.run?.phase == "restarting"
                } else if let start = reconnectStartedAt {
                    stillActive = Date().timeIntervalSince(start) < reconnectWindow
                } else {
                    stillActive = false
                }
                if !stillActive { break }
            }
        }
    }

    private func saveCheckInterval(_ minutes: Int) async {
        savingInterval = true
        errorMessage = nil
        defer { savingInterval = false }
        do {
            let saved = try await model.setUpdateCheckInterval(minutes)
            if let current = overview {
                overview = UpdateOverview(
                    installed: current.installed,
                    service: current.service,
                    canUpdate: current.canUpdate,
                    disabledReason: current.disabledReason,
                    canRollback: current.canRollback,
                    rollbackTarget: current.rollbackTarget,
                    active: current.active,
                    run: current.run,
                    lastCheck: current.lastCheck,
                    checkIntervalMinutes: saved
                )
            }
        } catch {
            errorMessage = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }

    private func checkNow() async {
        checking = true
        errorMessage = nil
        defer { checking = false }
        do {
            let result = try await model.checkForUpdates()
            let applyCheck = {
                if let current = overview {
                    overview = UpdateOverview(
                        installed: current.installed,
                        service: current.service,
                        canUpdate: current.canUpdate,
                        disabledReason: current.disabledReason,
                        canRollback: current.canRollback,
                        rollbackTarget: current.rollbackTarget,
                        active: current.active,
                        run: current.run,
                        lastCheck: result,
                        checkIntervalMinutes: current.checkIntervalMinutes
                    )
                }
            }
            if reduceMotion {
                applyCheck()
            } else {
                withAnimation(.spring(response: 0.36, dampingFraction: 0.86)) {
                    applyCheck()
                }
            }
            checkTrigger += 1
        } catch {
            errorMessage = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }

    private func startUpdate(force: Bool) async {
        launching = true
        errorMessage = nil
        reconnectStartedAt = nil
        defer { launching = false }
        do {
            let launched = try await model.startUpdate(force: force)
            lastPhase = launched.run.phase
            if let current = overview {
                overview = UpdateOverview(
                    installed: current.installed,
                    service: current.service,
                    canUpdate: false,
                    disabledReason: "An update is already in progress.",
                    canRollback: false,
                    rollbackTarget: current.rollbackTarget,
                    active: true,
                    run: launched.run,
                    lastCheck: current.lastCheck,
                    checkIntervalMinutes: current.checkIntervalMinutes
                )
            }
            startPolling()
        } catch {
            errorMessage = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }

    private func startRollback() async {
        launching = true
        errorMessage = nil
        reconnectStartedAt = nil
        defer { launching = false }
        do {
            let launched = try await model.rollbackUpdate()
            lastPhase = launched.run.phase
            if let current = overview {
                overview = UpdateOverview(
                    installed: current.installed,
                    service: current.service,
                    canUpdate: false,
                    disabledReason: "An update is already in progress.",
                    canRollback: false,
                    rollbackTarget: current.rollbackTarget,
                    active: true,
                    run: launched.run,
                    lastCheck: current.lastCheck,
                    checkIntervalMinutes: current.checkIntervalMinutes
                )
            }
            startPolling()
        } catch {
            errorMessage = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
        }
    }
}

private struct UpdateProgressBar: View {
    let progress: Double
    let tint: Color
    let animated: Bool
    let completionToken: Int
    let reduceMotion: Bool
    @State private var shimmerPhase: CGFloat = -1
    @State private var completionSweepPhase: CGFloat = -1
    @State private var showCompletionSweep = false

    var body: some View {
        GeometryReader { geo in
            let width = max(0, min(1, progress)) * geo.size.width
            ZStack(alignment: .leading) {
                Capsule()
                    .fill(MiloTheme.surfaceRaised)
                    .frame(height: 6)

                Capsule()
                    .fill(tint)
                    .frame(width: max(width, 8), height: 6)
                    .overlay {
                        if animated && !reduceMotion {
                            LinearGradient(
                                stops: [
                                    .init(color: .clear, location: 0),
                                    .init(color: .white.opacity(0.45), location: 0.5),
                                    .init(color: .clear, location: 1),
                                ],
                                startPoint: .leading,
                                endPoint: .trailing
                            )
                            .frame(width: max(width * 0.6, 40))
                            .offset(x: shimmerPhase * max(width, 80))
                            .clipShape(Capsule())
                        } else if showCompletionSweep && !reduceMotion {
                            LinearGradient(
                                stops: [
                                    .init(color: .clear, location: 0),
                                    .init(color: .white.opacity(0.65), location: 0.5),
                                    .init(color: .clear, location: 1),
                                ],
                                startPoint: .leading,
                                endPoint: .trailing
                            )
                            .frame(width: max(geo.size.width * 0.45, 56))
                            .offset(x: completionSweepPhase * max(geo.size.width, 120))
                            .clipShape(Capsule())
                        }
                    }
                    .clipShape(Capsule())
                    .animation(.easeOut(duration: 0.42), value: progress)
                    .animation(.easeInOut(duration: 0.3), value: tint)
            }
        }
        .frame(height: 6)
        .onAppear {
            if animated && !reduceMotion {
                withAnimation(.linear(duration: 1.5).repeatForever(autoreverses: false)) {
                    shimmerPhase = 1
                }
            }
        }
        .onChange(of: animated) { _, active in
            if active && !reduceMotion {
                shimmerPhase = -1
                withAnimation(.linear(duration: 1.5).repeatForever(autoreverses: false)) {
                    shimmerPhase = 1
                }
            } else {
                shimmerPhase = -1
            }
        }
        .onChange(of: completionToken) { _, newValue in
            guard newValue > 0, !reduceMotion else { return }
            showCompletionSweep = true
            completionSweepPhase = -0.8
            withAnimation(.easeInOut(duration: 0.72)) {
                completionSweepPhase = 0.9
            }
            Task {
                try? await Task.sleep(for: .milliseconds(760))
                showCompletionSweep = false
                completionSweepPhase = -0.8
            }
        }
    }
}
