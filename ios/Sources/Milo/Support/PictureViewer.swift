import SwiftUI
import UIKit

/**
 A picture drawn in place, and the whole of it when pressed: full screen, pinch and double
 tap to zoom, drag around it once it is zoomed, and a drag down to give it back.

 One view for every picture the app draws — the files delivered into a conversation, one in
 a reply, one in the panel — so a picture behaves the same wherever it stands rather than
 the chat having a viewer and the panel not. The bytes arrive through the same URL the
 image loader already holds, so the platform's cache answers the full screen instead of the
 daemon being asked for the same file twice.
 */
struct Picture: View {
    /// Default inline size cap in chat threads so tall screenshots stay compact
    /// until tapped open in `PictureViewer`.
    static let chatMaxWidth: CGFloat = 240
    static let chatMaxHeight: CGFloat = 220

    let url: URL
    /// The words that stand for the picture where it cannot be drawn, and what the
    /// accessible reading of it says.
    var alt: String = ""
    /// The widest it draws in place. The thread leaves it at the width of a message; the
    /// panel hands it the column.
    var maxWidth: CGFloat? = Picture.chatMaxWidth
    /// The tallest it draws in place. The thread caps tall images so a screenshot does not
    /// fill the screen; the panel leaves it uncapped.
    var maxHeight: CGFloat? = Picture.chatMaxHeight
    var alignment: Alignment = .leading
    /// The picture's own travel into the full screen: it grows out of where it stands
    /// rather than another screen sliding over it.
    @Namespace private var zoom
    @State private var open = false

    var body: some View {
        AsyncImage(url: url) { phase in
            switch phase {
            case .success(let image):
                Button { open = true } label: {
                    image
                        .resizable()
                        .scaledToFit()
                        .clipShape(RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
                }
                .buttonStyle(PressableStyle())
                .matchedTransitionSource(id: "picture", in: zoom)
                .accessibilityLabel(alt.isEmpty ? "Picture" : alt)
                .accessibilityHint("Opens the picture to zoom")
            case .empty:
                RoundedRectangle(cornerRadius: MiloTheme.Radius.md)
                    .fill(MiloTheme.surface)
                    .frame(height: min(160, maxHeight ?? 160))
                    .overlay { ProgressView().controlSize(.small) }
            case .failure:
                // A picture that will not load says so, rather than leaving an empty box
                // standing in its place.
                Text("That picture could not be shown.")
                    .font(MiloTheme.Text.small)
                    .foregroundStyle(MiloTheme.muted)
            @unknown default:
                EmptyView()
            }
        }
        .frame(maxWidth: maxWidth, maxHeight: maxHeight, alignment: alignment)
        .fullScreenCover(isPresented: $open) {
            PictureViewer(url: url, alt: alt)
                .navigationTransition(.zoom(sourceID: "picture", in: zoom))
                .presentationBackground(.clear)
        }
    }
}

/**
 The picture on its own, over everything: the conversation stays behind it, dimmed, rather
 than being replaced by another page — so the drag that puts the picture away gives back
 what it was being looked at in.

 The bytes are read here rather than handed over, because the loader on the page holds a
 drawn `Image` and not the file. The request is the one the thumbnail already made, and the
 platform's cache is what answers it.
 */
struct PictureViewer: View {
    let url: URL?
    let initialImage: UIImage?
    var alt: String = ""
    @Environment(\.dismiss) private var dismiss
    @Environment(AppModel.self) private var model
    @State private var read: Read = .waiting
    @State private var chromeVisible = true
    @State private var zoomScale: CGFloat = 1
    @State private var resetToken = 0
    @State private var sharing = false
    @State private var copied = false
    @State private var copyResetTask: Task<Void, Never>?
    @State private var pullOffset: CGFloat = 0

    private var pullProgress: CGFloat {
        min(1, max(0, pullOffset / 240))
    }

    init(url: URL, alt: String = "") {
        self.url = url
        self.initialImage = nil
        self.alt = alt
    }

    init(image: UIImage, alt: String = "") {
        self.url = nil
        self.initialImage = image
        self.alt = alt
    }

    private enum Read {
        case waiting
        case picture(UIImage, data: Data?, mimeType: String?)
        case failed
    }

    private var activePicture: UIImage? {
        if let initialImage { return initialImage }
        if case .picture(let picture, _, _) = read { return picture }
        return nil
    }

    var body: some View {
        ZStack {
            Color.black
                .opacity(1 - pullProgress * 0.65)
                .ignoresSafeArea()
            content
                .offset(y: pullOffset)
                .scaleEffect(1 - pullProgress * 0.08)
        }
        .safeAreaInset(edge: .top, spacing: 0) {
            topBar
                .opacity(chromeVisible ? (1 - pullProgress * 1.4).clampedToOpacity : 0)
                .allowsHitTesting(chromeVisible && pullOffset == 0)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            if let picture = activePicture {
                VStack(spacing: MiloTheme.Space.two) {
                    if copied {
                        Label("Copied to clipboard", systemImage: "checkmark.circle.fill")
                            .font(MiloTheme.Text.small)
                            .fontWeight(.semibold)
                            .foregroundStyle(.white)
                            .padding(.horizontal, MiloTheme.Space.four)
                            .padding(.vertical, MiloTheme.Space.two)
                            .glassEffect(.regular, in: Capsule())
                            .allowsHitTesting(false)
                            .transition(.move(edge: .bottom).combined(with: .opacity))
                    }
                    bottomBar(for: picture)
                }
                .opacity(chromeVisible ? (1 - pullProgress * 1.4).clampedToOpacity : 0)
                .allowsHitTesting(chromeVisible && pullOffset == 0)
            }
        }
        // The viewer is its own world: a picture is looked at, and what is drawn over it is
        // white whichever appearance the page behind wears.
        .preferredColorScheme(.dark)
        .sensoryFeedback(.success, trigger: copied, condition: { _, copied in copied })
        .sheet(isPresented: $sharing) {
            if let picture = activePicture {
                ActivitySheet(items: [picture])
            }
        }
        .task(id: url) { await load() }
    }

    @ViewBuilder
    private var topBar: some View {
        HStack(spacing: MiloTheme.Space.two) {
            if zoomScale > PictureZoom.zoomedThreshold {
                Button {
                    resetToken += 1
                } label: {
                    Text(String(format: "%.1f×", zoomScale))
                        .font(MiloTheme.Text.base.monospacedDigit())
                        .fontWeight(.semibold)
                        .foregroundStyle(MiloTheme.foreground)
                        .padding(.horizontal, MiloTheme.Space.four)
                        .frame(height: 44)
                        .glassEffect(.regular.interactive(), in: Capsule())
                }
                .buttonStyle(PressableStyle())
                .accessibilityLabel("Reset zoom")
                .transition(.opacity.combined(with: .scale(scale: 0.9)))
            } else if !alt.isEmpty {
                Text(alt)
                    .font(MiloTheme.Text.base)
                    .fontWeight(.medium)
                    .foregroundStyle(MiloTheme.foreground)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .padding(.horizontal, MiloTheme.Space.four)
                    .frame(height: 44)
                    .glassEffect(.regular, in: Capsule())
                    .allowsHitTesting(false)
                    .transition(.opacity.combined(with: .scale(scale: 0.95)))
            }

            Spacer(minLength: 0)

            if activePicture != nil {
                Button {
                    sharing = true
                } label: {
                    Image(systemName: "square.and.arrow.up")
                        .font(.system(size: 17, weight: .semibold))
                        .foregroundStyle(MiloTheme.foreground)
                        .frame(width: 44, height: 44)
                        .glassEffect(.regular.interactive(), in: Circle())
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Share picture")
            }

            Button {
                dismiss()
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 17, weight: .semibold))
                    .foregroundStyle(MiloTheme.foreground)
                    .frame(width: 44, height: 44)
                    .glassEffect(.regular.interactive(), in: Circle())
                    .contentShape(Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close the picture")
        }
        .padding(.horizontal, MiloTheme.Space.three)
        .padding(.top, MiloTheme.Space.two)
        .padding(.bottom, MiloTheme.Space.two)
        .animation(.easeInOut(duration: 0.2), value: zoomScale > PictureZoom.zoomedThreshold)
    }

    @ViewBuilder
    private func bottomBar(for picture: UIImage) -> some View {
        HStack(spacing: MiloTheme.Space.three) {
            Button {
                addToPrompt(picture)
            } label: {
                Label("Add to prompt", systemImage: "plus.bubble")
                    .font(MiloTheme.Text.base)
                    .fontWeight(.medium)
                    .foregroundStyle(MiloTheme.foreground)
                    .padding(.horizontal, MiloTheme.Space.four)
                    .frame(height: 44)
                    .glassEffect(.regular.interactive(), in: Capsule())
                    .contentShape(Capsule())
            }
            .buttonStyle(.plain)

            Button {
                copyPicture(picture)
            } label: {
                Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc")
                    .font(MiloTheme.Text.base)
                    .fontWeight(.medium)
                    .foregroundStyle(MiloTheme.foreground)
                    .padding(.horizontal, MiloTheme.Space.four)
                    .frame(height: 44)
                    .glassEffect(.regular.interactive(), in: Capsule())
                    .contentShape(Capsule())
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, MiloTheme.Space.three)
        .padding(.bottom, MiloTheme.Space.three)
    }

    @ViewBuilder
    private var content: some View {
        if let initialImage {
            zoomView(for: initialImage)
        } else {
            switch read {
            case .waiting:
                ProgressView()
                    .controlSize(.large)
                    .tint(.white)
            case .failed:
                Text("That picture could not be opened.")
                    .font(MiloTheme.Text.base)
                    .foregroundStyle(.white.opacity(0.75))
                    .multilineTextAlignment(.center)
                    .padding(MiloTheme.margin)
            case .picture(let picture, _, _):
                zoomView(for: picture)
            }
        }
    }

    private func zoomView(for picture: UIImage) -> some View {
        ZoomingPicture(
            image: picture,
            resetToken: resetToken,
            onTap: { withAnimation(.easeInOut(duration: 0.2)) { chromeVisible.toggle() } },
            onZoomChange: { zoomScale = $0 },
            onPullChange: { pullOffset = $0 },
            onPullEnd: { shouldDismiss in
                if shouldDismiss {
                    dismiss()
                } else {
                    withAnimation(.spring(response: 0.28, dampingFraction: 0.85)) {
                        pullOffset = 0
                    }
                }
            }
        )
        .ignoresSafeArea()
        .accessibilityLabel(alt.isEmpty ? "Picture" : alt)
    }

    private func addToPrompt(_ picture: UIImage) {
        let draft: AttachmentDraft?
        if case .picture(_, let data?, let mimeType) = read,
           data.count <= AttachmentDraft.maxBytes,
           let resolved = Self.resolvedImageFormat(data: data, mimeType: mimeType) {
            let name = Self.attachmentName(from: alt, defaultExtension: resolved.ext)
            draft = AttachmentDraft(name: name, mimeType: resolved.mimeType, data: data)
        } else if let png = picture.pngData(), png.count <= AttachmentDraft.maxBytes {
            let name = Self.attachmentName(from: alt, defaultExtension: "png")
            draft = AttachmentDraft(name: name, mimeType: "image/png", data: png)
        } else if let jpeg = picture.jpegData(compressionQuality: 0.9), jpeg.count <= AttachmentDraft.maxBytes {
            let name = Self.attachmentName(from: alt, defaultExtension: "jpg")
            draft = AttachmentDraft(name: name, mimeType: "image/jpeg", data: jpeg)
        } else {
            draft = nil
        }

        model.attachToPrompt(draft)
        dismiss()
    }

    private static func resolvedImageFormat(data: Data, mimeType: String?) -> (mimeType: String, ext: String)? {
        if let mime = mimeType?.lowercased(), mime.hasPrefix("image/") {
            let rawExt = String(mime.split(separator: "/").last ?? "png")
            let ext = rawExt == "jpeg" ? "jpg" : rawExt
            return (mime, ext)
        }
        let bytes = [UInt8](data.prefix(12))
        if bytes.starts(with: [0x89, 0x50, 0x4E, 0x47]) {
            return ("image/png", "png")
        }
        if bytes.starts(with: [0xFF, 0xD8, 0xFF]) {
            return ("image/jpeg", "jpg")
        }
        if bytes.starts(with: [0x47, 0x49, 0x46, 0x38]) {
            return ("image/gif", "gif")
        }
        if bytes.count >= 12,
           bytes[0...3] == [0x52, 0x49, 0x46, 0x46],
           bytes[8...11] == [0x57, 0x45, 0x42, 0x50] {
            return ("image/webp", "webp")
        }
        return nil
    }

    private static func attachmentName(from alt: String, defaultExtension ext: String) -> String {
        let trimmed = alt.trimmingCharacters(in: .whitespacesAndNewlines)
        let imageExtensions = ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif"]
        let currentExt = (trimmed as NSString).pathExtension.lowercased()
        if !trimmed.isEmpty, imageExtensions.contains(currentExt), !trimmed.contains("/") {
            return trimmed
        }
        return "picture.\(ext)"
    }

    private func copyPicture(_ picture: UIImage) {
        UIPasteboard.general.image = picture
        copyResetTask?.cancel()
        withAnimation(.easeInOut(duration: 0.15)) { copied = true }
        copyResetTask = Task { @MainActor in
            try? await Task.sleep(for: .seconds(1.5))
            guard !Task.isCancelled else { return }
            withAnimation(.easeInOut(duration: 0.15)) { copied = false }
        }
    }

    private func load() async {
        if let initialImage {
            read = .picture(initialImage, data: nil, mimeType: nil)
            return
        }
        guard let url else {
            read = .failed
            return
        }
        do {
            let (data, response) = try await URLSession.shared.data(from: url)
            guard let status = (response as? HTTPURLResponse)?.statusCode,
                  (200..<300).contains(status),
                  let picture = UIImage(data: data)
            else {
                read = .failed
                return
            }
            read = .picture(picture, data: data, mimeType: response.mimeType)
        } catch {
            // A picture still loading is not a failure when the viewer is the thing going
            // away: the task is cancelled as the cover closes.
            guard !Task.isCancelled else { return }
            read = .failed
        }
    }
}

/// The picture under the fingers. `UIScrollView` is the platform's own zooming, so the
/// pinch, the pan around it once zoomed and the bounce at the edges are its own. While
/// unzoomed, scrolling stays disabled so the system zoom transition's interactive
/// swipe-to-dismiss gesture handles pulling the picture back into its thumbnail.
private struct ZoomingPicture: UIViewRepresentable {
    let image: UIImage
    let resetToken: Int
    let onTap: () -> Void
    let onZoomChange: (CGFloat) -> Void
    let onPullChange: (CGFloat) -> Void
    let onPullEnd: (Bool) -> Void

    func makeUIView(context: Context) -> PictureZoom {
        let view = PictureZoom()
        view.show(image)
        view.resetToken = resetToken
        view.onTap = onTap
        view.onZoomChange = onZoomChange
        view.onPullChange = onPullChange
        view.onPullEnd = onPullEnd
        return view
    }

    func updateUIView(_ view: PictureZoom, context: Context) {
        view.show(image)
        if view.resetToken != resetToken {
            view.resetToken = resetToken
            view.resetZoom(animated: true)
        }
        view.onTap = onTap
        view.onZoomChange = onZoomChange
        view.onPullChange = onPullChange
        view.onPullEnd = onPullEnd
    }
}

private final class PictureZoom: UIView, UIScrollViewDelegate, UIGestureRecognizerDelegate {
    static let zoomedThreshold: CGFloat = 1.01
    private static let dismissDistance: CGFloat = 90
    private static let dismissVelocity: CGFloat = 500

    private let scroll = UIScrollView()
    private let photo = UIImageView()
    /// The size the photo takes before any zoom, kept apart from its frame: zooming writes
    /// the frame through the transform, so reading it back would look like a new fit.
    private var fitted: CGSize = .zero

    var resetToken = 0
    var onTap: (() -> Void)?
    var onZoomChange: ((CGFloat) -> Void)?
    var onPullChange: ((CGFloat) -> Void)?
    var onPullEnd: ((Bool) -> Void)?

    init() {
        super.init(frame: .zero)
        backgroundColor = .clear

        scroll.delegate = self
        scroll.minimumZoomScale = 1
        scroll.maximumZoomScale = 6
        scroll.bouncesZoom = true
        scroll.showsHorizontalScrollIndicator = false
        scroll.showsVerticalScrollIndicator = false
        scroll.contentInsetAdjustmentBehavior = .never
        scroll.panGestureRecognizer.isEnabled = false
        addSubview(scroll)

        photo.contentMode = .scaleAspectFit
        photo.isUserInteractionEnabled = false
        scroll.addSubview(photo)

        let doubleTap = UITapGestureRecognizer(target: self, action: #selector(zoomed(_:)))
        doubleTap.numberOfTapsRequired = 2
        addGestureRecognizer(doubleTap)

        // A single tap toggles the viewer controls, waiting for a second tap that would zoom.
        let tap = UITapGestureRecognizer(target: self, action: #selector(tapped))
        tap.require(toFail: doubleTap)
        addGestureRecognizer(tap)

        // A generous full-screen downward drag closes the picture while unzoomed.
        let dismissPan = UIPanGestureRecognizer(target: self, action: #selector(pulled(_:)))
        dismissPan.delegate = self
        addGestureRecognizer(dismissPan)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { nil }

    func show(_ image: UIImage) {
        guard photo.image !== image else { return }
        photo.image = image
        fitted = .zero
        setNeedsLayout()
    }

    func resetZoom(animated: Bool) {
        scroll.setZoomScale(1, animated: animated)
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        scroll.frame = bounds
        guard let image = photo.image, bounds.width > 0, bounds.height > 0 else { return }

        let fit = image.size.fitted(in: bounds.size)
        if fit != fitted {
            fitted = fit
            let resolutionScale = max(image.size.width / fit.width, image.size.height / fit.height)
            scroll.maximumZoomScale = min(12, max(6, resolutionScale * 2))
            scroll.zoomScale = 1
            scroll.panGestureRecognizer.isEnabled = false
            photo.transform = .identity
            photo.frame = CGRect(origin: .zero, size: fit)
            scroll.contentSize = fit
            onZoomChange?(1)
        }
        centre()
    }

    /// Where the picture sits when it is smaller than the screen, and what keeps it in the
    /// middle while it is being zoomed in either direction.
    private func centre() {
        guard fitted.width > 0, fitted.height > 0 else { return }
        let wide = fitted.width * scroll.zoomScale
        let tall = fitted.height * scroll.zoomScale
        scroll.contentInset = UIEdgeInsets(
            top: max(0, (bounds.height - tall) / 2),
            left: max(0, (bounds.width - wide) / 2),
            bottom: max(0, (bounds.height - tall) / 2),
            right: max(0, (bounds.width - wide) / 2)
        )
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? {
        photo
    }

    func scrollViewDidZoom(_ scrollView: UIScrollView) {
        // A finger on a zoomed picture is moving around it; at 1x, let the system
        // zoom-transition pan gesture handle interactive dismissal.
        let zoomed = scrollView.zoomScale > Self.zoomedThreshold
        scrollView.panGestureRecognizer.isEnabled = zoomed
        centre()
        onZoomChange?(scrollView.zoomScale)
    }

    @objc private func zoomed(_ gesture: UITapGestureRecognizer) {
        guard scroll.zoomScale <= Self.zoomedThreshold else {
            scroll.setZoomScale(1, animated: true)
            return
        }
        let raw = gesture.location(in: photo)
        let at = CGPoint(
            x: min(max(0, raw.x), photo.bounds.width),
            y: min(max(0, raw.y), photo.bounds.height)
        )
        let target = min(scroll.maximumZoomScale, 2.5)
        let size = CGSize(width: bounds.width / target, height: bounds.height / target)
        scroll.zoom(
            to: CGRect(x: at.x - size.width / 2, y: at.y - size.height / 2,
                       width: size.width, height: size.height),
            animated: true
        )
    }

    @objc private func tapped() {
        onTap?()
    }

    override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
        guard let pan = gestureRecognizer as? UIPanGestureRecognizer else { return true }
        guard scroll.zoomScale <= Self.zoomedThreshold else { return false }
        let velocity = pan.velocity(in: self)
        return velocity.y > 0 && abs(velocity.y) > abs(velocity.x) * 0.8
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
        false
    }

    @objc private func pulled(_ pan: UIPanGestureRecognizer) {
        let translation = pan.translation(in: self).y
        switch pan.state {
        case .began, .changed:
            onPullChange?(max(0, translation))
        case .ended:
            let velocity = pan.velocity(in: self).y
            let shouldDismiss = translation > Self.dismissDistance || velocity > Self.dismissVelocity
            onPullEnd?(shouldDismiss)
        case .cancelled, .failed:
            onPullEnd?(false)
        default:
            break
        }
    }
}

private extension CGFloat {
    var clampedToOpacity: Double {
        Double(Swift.min(1, Swift.max(0, self)))
    }
}

private struct ActivitySheet: UIViewControllerRepresentable {
    let items: [Any]

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: items, applicationActivities: nil)
    }

    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}

private extension CGSize {
    /// The size this takes inside a box, keeping its own shape.
    func fitted(in box: CGSize) -> CGSize {
        guard width > 0, height > 0, box.width > 0, box.height > 0 else { return .zero }
        let scale = min(box.width / width, box.height / height)
        return CGSize(width: width * scale, height: height * scale)
    }
}
