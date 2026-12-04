import XCTest
@testable import VeloxMDM

final class InviteTests: XCTestCase {
    func testParsesInviteAndKeepsPort() throws {
        let code = String(repeating: "abc", count: 14) + "_"
        let invite = try Invite(" https://mdm.example.com:8443/enroll?code=\(code)\n")
        XCTAssertEqual(invite.server.absoluteString, "https://mdm.example.com:8443")
        XCTAssertEqual(invite.code, code)
    }

    func testRejectsInvalidInviteAndCrossOriginProfiles() {
        let code = String(repeating: "a", count: 43)
        for value in [
            "http://mdm.example.com/enroll?code=\(code)",
            "https://a:b@mdm.example.com/enroll?code=\(code)",
            "https://mdm.example.com/enroll?code=\(code)&code=\(code)",
            "https://mdm.example.com/enroll?code=\(code)#anything",
            "https://mdm.example.com/another/path?code=\(code)"
        ] {
            XCTAssertThrowsError(try Invite(value))
        }
        XCTAssertFalse(Session.sameOrigin(URL(string: "https://mdm.example.com:8443/profiles/a.mobileconfig")!,
                                          URL(string: "https://mdm.example.com")!))
    }
}
