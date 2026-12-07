import XCTest

final class EnrollmentFlowTests: XCTestCase {
#if VELOX_WORK_FOCUS
    @MainActor func testAppPermissionSetupWaitsForEnrollment() {
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.staticTexts["Set up this device"].waitForExistence(timeout: 8))
        XCTAssertFalse(app.buttons["Lockdown Mode"].exists)
        XCTAssertFalse(app.staticTexts["Set up work app access"].exists)
    }
#endif

    @MainActor func testEnrollmentAndWorkspace() throws {
        guard let invite = ProcessInfo.processInfo.environment["VELOX_QA_INVITE"] else {
            throw XCTSkip("Launch the local device protocol fixture for this UI test.")
        }
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.staticTexts["Set up this device"].waitForExistence(timeout: 15))
        capture("Setup")
        let field = app.descendants(matching: .any)["enrollment-link"].firstMatch
        XCTAssertTrue(field.exists)
        field.tap()
        field.typeText(invite)
        app.buttons["enroll-button"].tap()
        XCTAssertTrue(app.staticTexts["Finish setup"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.buttons["download-profile"].exists)
        capture("Profile setup")

        let sync = app.buttons["check-enrollment"]
        for _ in 0..<10 where !app.buttons["tab-device"].exists {
            if sync.isEnabled && sync.exists { sync.tap() }
            if app.buttons["tab-device"].waitForExistence(timeout: 3) { break }
        }
        app.buttons["tab-device"].tap()
        XCTAssertTrue(app.staticTexts["Device enrolled"].waitForExistence(timeout: 4))
        capture("Device")
        app.buttons["tab-apps"].tap()
        XCTAssertTrue(app.staticTexts["Work apps"].firstMatch.waitForExistence(timeout: 4))
        XCTAssertTrue(app.staticTexts["Work Notes"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.staticTexts["1 app"].exists)
        XCTAssertFalse(app.staticTexts["Calendar"].exists)
        XCTAssertFalse(app.staticTexts["Catalog Only"].exists)
        XCTAssertFalse(app.staticTexts["com.example.preinstalled"].exists)
        XCTAssertFalse(app.buttons["Install Work Notes"].exists)
        capture("Work apps")
        app.buttons["tab-inbox"].tap()
        XCTAssertTrue(app.staticTexts["Welcome from IT"].waitForExistence(timeout: 4))
        capture("Inbox")
        app.staticTexts["Welcome from IT"].tap()
        XCTAssertTrue(app.staticTexts["Your iPhone is ready for work."].waitForExistence(timeout: 4))
        app.buttons["Done"].tap()
        XCTAssertTrue(app.staticTexts["Remote update from IT"].waitForExistence(timeout: 40))
        capture("Remote update")
        app.staticTexts["Welcome from IT"].tap()
        let draft = app.descendants(matching: .any)["reply-draft"].firstMatch
        XCTAssertTrue(draft.waitForExistence(timeout: 4))
        draft.tap()
        draft.typeText("Thanks!")
        app.buttons["Send reply"].tap()
        XCTAssertTrue(app.staticTexts["Thanks!"].waitForExistence(timeout: 7))
        app.buttons["Done"].tap()
        app.buttons["tab-device"].tap()
        app.buttons["tab-apps"].tap()
        app.buttons["tab-device"].tap()
        XCTAssertTrue(app.staticTexts["Device enrolled"].waitForExistence(timeout: 4))
    }

    @MainActor func testAgentPairingAndWorkAccess() throws {
        guard let invite = ProcessInfo.processInfo.environment["VELOX_QA_PAIRING_INVITE"] else {
            throw XCTSkip("Launch the Velox pairing fixture for this UI test.")
        }
        let app = XCUIApplication()
        app.launch()
        let field = app.descendants(matching: .any)["enrollment-link"].firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 15))
        field.tap()
        field.typeText(invite)
        app.buttons["enroll-button"].tap()
        XCTAssertTrue(app.staticTexts["Connected"].waitForExistence(timeout: 25))
        XCTAssertTrue(app.staticTexts["Velox MDM"].exists)
        XCTAssertFalse(app.buttons["download-profile"].exists)

        app.buttons["tab-apps"].tap()
        let workLink = app.staticTexts["Work portal"]
        XCTAssertTrue(workLink.waitForExistence(timeout: 10))
        requestChange("Pause test work links", in: app)
        XCTAssertTrue(app.staticTexts["Work access paused by IT"].waitForExistence(timeout: 25))
        XCTAssertFalse(workLink.exists)
        capture("Work access paused")
        requestChange("Restore test work links", in: app)
        XCTAssertTrue(workLink.waitForExistence(timeout: 25))
        capture("Work access restored")
    }

    @MainActor private func requestChange(_ message: String, in app: XCUIApplication) {
        app.buttons["tab-inbox"].tap()
        app.staticTexts[message].firstMatch.tap()
        app.buttons["Done"].tap()
        app.buttons["tab-apps"].tap()
    }

    private func capture(_ name: String) {
        let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
