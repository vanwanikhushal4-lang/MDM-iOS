import Foundation

final class ContentBlocker: NSObject, NSExtensionRequestHandling {
    func beginRequest(with context: NSExtensionContext) {
        guard let rules = Bundle(for: Self.self).url(forResource: "OutlookWebRules", withExtension: "json"),
              let provider = NSItemProvider(contentsOf: rules) else {
            context.cancelRequest(withError: CocoaError(.fileReadNoSuchFile))
            return
        }

        let response = NSExtensionItem()
        response.attachments = [provider]
        context.completeRequest(returningItems: [response])
    }
}
