#import <Foundation/Foundation.h>
#import <objc/message.h>
#import <dlfcn.h>
#import <TargetConditionals.h>
#include <notify.h>
#if !TARGET_OS_SIMULATOR
#error This helper is only for the iOS Simulator.
#endif

int main(void) {
    @autoreleasepool {
        notify_post("com.apple.managedconfiguration.effectivesettingschanged");
        notify_post("com.apple.managedconfiguration.restrictionchanged");
        dlopen("/System/Library/PrivateFrameworks/ManagedConfiguration.framework/ManagedConfiguration", RTLD_NOW);
        Class connectionClass = NSClassFromString(@"MCProfileConnection");
        if (!connectionClass) return 1;
        id connection = ((id (*)(id, SEL))objc_msgSend)(connectionClass, NSSelectorFromString(@"sharedConnection"));
        NSSet *blocked = ((id (*)(id, SEL))objc_msgSend)(connection, NSSelectorFromString(@"effectiveBlockedAppBundleIDs"));
        if (![blocked isKindOfClass:NSSet.class]) return 2;
        NSData *json = [NSJSONSerialization dataWithJSONObject:blocked.allObjects options:0 error:nil];
        fwrite(json.bytes, 1, json.length, stdout);
    }
}
