import AVKit
import SwiftUI

/// An inline video player for a delivered attachment, with a compact footer for
/// the filename, size, and opening/saving the file.
struct VideoAttachment: View {
    let url: URL
    let name: String
    let size: Int

    @State private var player: AVPlayer?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            VideoPlayer(player: player)
                .frame(maxWidth: 280)
                .aspectRatio(16 / 9, contentMode: .fit)
                .background(Color.black)

            AttachmentMediaFooter(url: url, name: name, size: size)
        }
        .frame(maxWidth: 280, alignment: .leading)
        .background(MiloTheme.surface)
        .clipShape(RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
        .onAppear {
            if player == nil {
                player = AVPlayer(url: url)
            }
        }
        .onDisappear {
            player?.pause()
        }
    }
}

/// An inline audio player for a delivered attachment, with a play/pause control,
/// filename, size, and a link to open/save the file.
struct AudioAttachment: View {
    let url: URL
    let name: String
    let size: Int

    @State private var player: AVPlayer?
    @State private var playing = false

    var body: some View {
        HStack(spacing: MiloTheme.Space.two) {
            Button {
                togglePlayback()
            } label: {
                Image(systemName: playing ? "pause.fill" : "play.fill")
                    .font(MiloTheme.Text.base)
                    .foregroundStyle(MiloTheme.foreground)
                    .frame(width: 28, height: 28)
            }
            .buttonStyle(PressableStyle())
            .accessibilityLabel(playing ? "Pause \(name)" : "Play \(name)")

            VStack(alignment: .leading, spacing: 2) {
                Text(name)
                    .font(MiloTheme.Text.base)
                    .foregroundStyle(MiloTheme.foreground)
                    .lineLimit(1)
                Text(Attachments.bytes(size))
                    .font(MiloTheme.Text.small)
                    .foregroundStyle(MiloTheme.muted)
            }

            Spacer(minLength: MiloTheme.Space.two)

            Link(destination: url) {
                Image(systemName: "arrow.down.circle")
                    .font(MiloTheme.Text.base)
                    .foregroundStyle(MiloTheme.muted)
            }
            .accessibilityLabel("Open \(name)")
        }
        .padding(MiloTheme.Space.three)
        .frame(maxWidth: 280, alignment: .leading)
        .background(MiloTheme.surface, in: RoundedRectangle(cornerRadius: MiloTheme.Radius.md))
        .onAppear {
            if player == nil {
                player = AVPlayer(url: url)
            }
        }
        .onDisappear {
            player?.pause()
            playing = false
        }
    }

    private func togglePlayback() {
        let active = player ?? AVPlayer(url: url)
        if player == nil {
            player = active
        }
        if playing {
            active.pause()
            playing = false
        } else {
            if let item = active.currentItem,
               item.duration.isNumeric,
               active.currentTime() >= item.duration {
                active.seek(to: .zero)
            }
            active.play()
            playing = true
        }
    }
}

private struct AttachmentMediaFooter: View {
    let url: URL
    let name: String
    let size: Int

    var body: some View {
        HStack(spacing: MiloTheme.Space.two) {
            Text(name)
                .font(MiloTheme.Text.small)
                .foregroundStyle(MiloTheme.foreground)
                .lineLimit(1)
            Spacer(minLength: MiloTheme.Space.two)
            Text(Attachments.bytes(size))
                .font(MiloTheme.Text.small)
                .foregroundStyle(MiloTheme.muted)
            Link(destination: url) {
                Image(systemName: "arrow.down.circle")
                    .font(MiloTheme.Text.small)
                    .foregroundStyle(MiloTheme.muted)
            }
            .accessibilityLabel("Open \(name)")
        }
        .padding(.horizontal, MiloTheme.Space.three)
        .padding(.vertical, MiloTheme.Space.two)
    }
}
