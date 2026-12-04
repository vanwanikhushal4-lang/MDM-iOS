import SwiftUI

enum Palette {
    static let canvas = Color(red: 0.952, green: 0.958, blue: 0.938)
    static let surface = Color(red: 0.997, green: 0.998, blue: 0.989)
    static let ink = Color(red: 0.063, green: 0.133, blue: 0.105)
    static let secondary = Color(red: 0.265, green: 0.337, blue: 0.293)
    static let green = Color(red: 0.15, green: 0.34, blue: 0.25)
    static let leaf = Color(red: 0.80, green: 0.94, blue: 0.61)
    static let mint = Color(red: 0.90, green: 0.94, blue: 0.86)
    static let line = Color(red: 0.87, green: 0.90, blue: 0.85)
    static let rust = Color(red: 0.56, green: 0.24, blue: 0.13)
}

struct TouchStyle: ButtonStyle {
    @Environment(\.accessibilityReduceMotion) private var reduced

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed && !reduced ? 0.972 : 1)
            .opacity(configuration.isPressed ? 0.75 : 1)
            .animation(reduced ? nil : .spring(response: 0.30, dampingFraction: 0.66), value: configuration.isPressed)
    }
}

struct PrimaryLabel: View {
    let text: String
    let icon: String
    var busy = false

    var body: some View {
        HStack(spacing: 10) {
            if busy {
                ProgressView().tint(Palette.leaf)
            } else {
                Image(systemName: icon).font(.system(size: 15, weight: .semibold))
            }
            Text(text).font(.headline)
        }
        .foregroundStyle(Palette.leaf)
        .frame(maxWidth: .infinity, minHeight: 54)
        .padding(.horizontal, 12)
        .background(Palette.ink, in: RoundedRectangle(cornerRadius: 17))
        .contentShape(.interaction, RoundedRectangle(cornerRadius: 17))
    }
}

struct SectionTitle: View {
    let title: String
    var detail: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.title2.weight(.semibold)).foregroundStyle(Palette.ink)
                .accessibilityAddTraits(.isHeader)
            if let detail {
                Text(detail).font(.subheadline).foregroundStyle(Palette.secondary)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

struct Tile<Content: View>: View {
    let content: Content

    init(@ViewBuilder content: () -> Content) { self.content = content() }

    var body: some View {
        content.padding(17)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Palette.surface, in: RoundedRectangle(cornerRadius: 20))
            .overlay(RoundedRectangle(cornerRadius: 20).strokeBorder(Palette.line))
    }
}

struct TileIcon: View {
    let name: String

    var body: some View {
        Image(systemName: name)
            .font(.system(size: 18, weight: .medium))
            .foregroundStyle(Palette.green)
            .frame(width: 43, height: 43)
            .background(Palette.mint, in: RoundedRectangle(cornerRadius: 13))
            .accessibilityHidden(true)
    }
}

struct InlineError: View {
    let text: String

    var body: some View {
        Label(text, systemImage: "exclamationmark.circle.fill")
            .font(.subheadline)
            .foregroundStyle(Palette.rust)
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color(red: 0.99, green: 0.93, blue: 0.89), in: RoundedRectangle(cornerRadius: 12))
    }
}

enum StatusEmblem {
    case setup, pending, managed, retired

    var symbol: String {
        switch self {
        case .setup: "shield"
        case .pending: "arrow.down.document"
        case .managed: "checkmark.shield.fill"
        case .retired: "shield.slash"
        }
    }
}

struct SignalCard: View {
    let emblem: StatusEmblem
    let title: String
    let description: String
    @Environment(\.accessibilityReduceMotion) private var reduced
    @Environment(\.scenePhase) private var scene
    @State private var sweeping = false

    var body: some View {
        VStack(alignment: .leading, spacing: 1) {
            ZStack {
                Circle().fill(Palette.leaf.opacity(0.10)).frame(width: 143).blur(radius: 30)
                    .scaleEffect(sweeping ? 1.24 : 0.85)
                Circle().stroke(Palette.leaf.opacity(0.12), lineWidth: 1).frame(width: 149, height: 149)
                Circle().stroke(Palette.leaf.opacity(0.18), lineWidth: 1).frame(width: 119, height: 119)
                Circle().trim(from: 0.06, to: 0.28)
                    .stroke(
                        AngularGradient(colors: [Palette.leaf.opacity(0.14), Palette.leaf], center: .center, startAngle: .degrees(20), endAngle: .degrees(105)),
                        style: StrokeStyle(lineWidth: 2, lineCap: .round)
                    )
                    .frame(width: 149, height: 149)
                    .rotationEffect(.degrees(sweeping ? 360 : 0))
                RoundedRectangle(cornerRadius: 23)
                    .fill(.white.opacity(0.07))
                    .overlay(RoundedRectangle(cornerRadius: 23).strokeBorder(Palette.leaf.opacity(0.25)))
                    .frame(width: 73, height: 73)
                Image(systemName: emblem.symbol)
                    .font(.system(size: 37, weight: .light))
                    .foregroundStyle(Palette.leaf)
                    .contentTransition(.symbolEffect(.replace))
            }
            .accessibilityHidden(true)
            .frame(height: 165)
            .frame(maxWidth: .infinity)
            .task(id: scene == .active && !reduced && emblem != .retired) {
                var transaction = Transaction(animation: nil)
                transaction.disablesAnimations = true
                withTransaction(transaction) { sweeping = false }
                guard scene == .active, !reduced, emblem != .retired else { return }
                await Task.yield()
                guard !Task.isCancelled else { return }
                withAnimation(.linear(duration: 9).repeatForever(autoreverses: false)) { sweeping = true }
            }
            VStack(alignment: .leading, spacing: 7) {
                Text(title)
                    .font(.system(.largeTitle, design: .default, weight: .semibold))
                    .tracking(-1.3)
                    .foregroundStyle(.white)
                    .accessibilityAddTraits(.isHeader)
                Text(description)
                    .font(.subheadline)
                    .foregroundStyle(Color.white.opacity(0.77))
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.top, 4)
            .padding(.bottom, 25)
            .padding(.horizontal, 23)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background {
            LinearGradient(colors: [Palette.ink, Color(red: 0.10, green: 0.24, blue: 0.18)],
                           startPoint: .bottomLeading, endPoint: .topTrailing)
        }
        .clipShape(RoundedRectangle(cornerRadius: 24))
    }
}

struct IntroReveal: ViewModifier {
    @Environment(\.accessibilityReduceMotion) private var reduced
    @State private var visible = false

    func body(content: Content) -> some View {
        content
            .opacity(visible || reduced ? 1 : 0)
            .offset(y: visible || reduced ? 0 : 13)
            .task {
                guard !visible else { return }
                if reduced { visible = true; return }
                await Task.yield()
                guard !Task.isCancelled else { return }
                withAnimation(.spring(response: 0.48, dampingFraction: 0.77)) { visible = true }
            }
    }
}
