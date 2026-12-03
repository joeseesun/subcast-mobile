/**
 * [INPUT]: 依赖 MobilePlugin.updateGlassDock 传入的 GlassDockState（由 src/components/MobileDock.tsx 生成）
 * [OUTPUT]: 提供 GlassDock（iOS 26+ 原生 Liquid Glass 标签栏与迷你播放条）
 * [POS]: iOS 底部 dock 的唯一原生渲染者。点按经 glass-dock-action 事件回到 Web；宽度只由屏幕决定
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import SwiftUI
import UIKit

struct GlassDockState: Decodable, Equatable {
  struct Tab: Decodable, Equatable, Identifiable {
    let id: String
    let title: String
  }

  struct Player: Decodable, Equatable {
    let id: String
    let title: String
    let show: String?
    let artwork: URL?
    let playLabel: String
    let isPlaying: Bool
    let isLoading: Bool
    let canPlay: Bool
    let progress: Double
    let queueLabel: String?
  }

  let visible: Bool
  let tabs: [Tab]
  let selected: String
  let player: Player?
}

@available(iOS 26.0, *)
final class GlassDock {
  private let model = Model()
  private var host: UIHostingController<Dock>?
  private var height: NSLayoutConstraint?

  final class Model: ObservableObject {
    @Published var state: GlassDockState?
  }

  func update(_ state: GlassDockState, in parent: UIViewController, action: @escaping (String, String) -> Void) {
    guard state.visible, !state.tabs.isEmpty || state.player != nil else {
      host?.view.isHidden = true
      return
    }
    if model.state != state { model.state = state }
    if host == nil {
      let controller = UIHostingController(rootView: Dock(model: model, action: action))
      controller.safeAreaRegions = []
      controller.view.backgroundColor = .clear
      controller.view.translatesAutoresizingMaskIntoConstraints = false
      // The dock's width comes from the screen, never from SwiftUI's ideal size: the title's
      // maxWidth: .infinity makes that ideal huge, and at equal priority it pushed the dock to
      // its 500pt cap, centred off both screen edges (artwork, queue and capsule corners clipped).
      controller.sizingOptions = []
      controller.view.setContentHuggingPriority(.defaultLow, for: .horizontal)
      controller.view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
      parent.addChild(controller)
      parent.view.addSubview(controller.view)
      let safe = parent.view.safeAreaLayoutGuide
      let preferredWidth = controller.view.widthAnchor.constraint(equalTo: safe.widthAnchor, constant: -24)
      preferredWidth.priority = .required - 1
      let height = controller.view.heightAnchor.constraint(equalToConstant: 0)
      NSLayoutConstraint.activate([
        controller.view.centerXAnchor.constraint(equalTo: safe.centerXAnchor),
        controller.view.bottomAnchor.constraint(equalTo: safe.bottomAnchor, constant: -4),
        controller.view.widthAnchor.constraint(lessThanOrEqualToConstant: 500),
        controller.view.leadingAnchor.constraint(greaterThanOrEqualTo: safe.leadingAnchor, constant: 12),
        controller.view.trailingAnchor.constraint(lessThanOrEqualTo: safe.trailingAnchor, constant: -12),
        preferredWidth,
        height
      ])
      controller.didMove(toParent: parent)
      self.height = height
      host = controller
    }
    let hasTabs = !state.tabs.isEmpty
    let hasPlayer = state.player != nil
    height?.constant = (hasTabs ? 56 : 0) + (hasPlayer ? 58 : 0) + (hasTabs && hasPlayer ? 7 : 0)
    host?.view.isHidden = false
    if let view = host?.view { parent.view.bringSubviewToFront(view) }
  }
}

@available(iOS 26.0, *)
private struct Dock: View {
  @ObservedObject var model: GlassDock.Model
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @Environment(\.colorScheme) private var colorScheme
  @Namespace private var selection
  let action: (String, String) -> Void

  private var accent: Color {
    colorScheme == .dark ? Color(red: 1, green: 0.67, blue: 0.54) : Color(red: 0.65, green: 0.21, blue: 0.13)
  }

  var body: some View {
    if let state = model.state {
      GlassEffectContainer(spacing: 6) {
        VStack(spacing: 7) {
          if let player = state.player { miniPlayer(player) }
          if !state.tabs.isEmpty { navigation(state) }
        }
      }
    }
  }

  private func navigation(_ state: GlassDockState) -> some View {
    HStack(spacing: 0) {
      ForEach(state.tabs) { tab in
        let current = tab.id == state.selected
        Button {
          if !current { UISelectionFeedbackGenerator().selectionChanged() }
          action("tab", tab.id)
        } label: {
          VStack(spacing: 2) {
            Image(navAsset(tab.id))
              .renderingMode(.template)
              .resizable()
              .frame(width: 22, height: 22)
              .accessibilityHidden(true)
            Text(tab.title)
              .font(.caption2.weight(current ? .semibold : .medium))
              .lineLimit(1)
          }
          .foregroundStyle(current ? accent : Color.primary)
          .frame(maxWidth: .infinity)
          .frame(height: 48)
          .contentShape(.capsule)
          .background {
            if current {
              Capsule().fill(accent.opacity(0.13))
                .matchedGeometryEffect(id: "active", in: selection)
            }
          }
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(current ? .isSelected : [])
      }
    }
    .padding(4)
    .glassEffect(.regular.interactive())
    .animation(reduceMotion ? nil : .smooth(duration: 0.25), value: state.selected)
  }

  private func navAsset(_ id: String) -> String {
    switch id {
    case "latest": return "BrandNavHome"
    case "discover": return "BrandNavDiscover"
    default: return "BrandNavLibrary"
    }
  }

  private func miniPlayer(_ player: GlassDockState.Player) -> some View {
    HStack(spacing: 6) {
      Button { action("open", player.id) } label: {
        HStack(spacing: 10) {
          AsyncImage(url: player.artwork) { phase in
            if let image = phase.image {
              image.resizable().scaledToFill()
            } else {
              Image(systemName: "waveform").frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color.primary.opacity(0.07))
            }
          }
          .frame(width: 40, height: 40)
          .clipShape(.rect(cornerRadius: 10))
          .accessibilityHidden(true)

          VStack(alignment: .leading, spacing: 3) {
            Text(player.title).font(.subheadline.weight(.semibold)).lineLimit(1)
            if let show = player.show { Text(show).font(.caption).foregroundStyle(.secondary).lineLimit(1) }
            if player.progress > 0 {
              GeometryReader { bar in
                Capsule().fill(accent.opacity(0.13))
                  .overlay(alignment: .leading) {
                    Capsule().fill(accent)
                      .frame(width: bar.size.width * min(1, max(0, player.progress)))
                  }
              }
              .frame(height: 2)
              .accessibilityHidden(true)
            }
          }
          .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(height: 46)
        .contentShape(.rect)
      }
      .buttonStyle(.plain)
      .accessibilityElement(children: .combine)

      Button { action("play", player.id) } label: {
        Group {
          if player.isLoading { ProgressView().controlSize(.small) }
          else { Image(systemName: player.isPlaying ? "pause.fill" : "play.fill").font(.system(size: 19, weight: .semibold)) }
        }
        .frame(width: 42, height: 46)
        .contentShape(.circle)
      }
      .buttonStyle(.plain)
      .disabled(!player.canPlay)
      .accessibilityLabel(player.playLabel)

      Button { action("queue", player.id) } label: {
        Image(systemName: "list.bullet")
          .font(.system(size: 16, weight: .medium))
          .foregroundStyle(.secondary)
          .frame(width: 38, height: 46)
          .contentShape(.circle)
      }
      .buttonStyle(.plain)
      .accessibilityLabel(player.queueLabel ?? "播放列表")
    }
    .padding(.leading, 9)
    .padding(.trailing, 6)
    .frame(height: 58)
    .glassEffect(.regular.interactive())
  }
}
