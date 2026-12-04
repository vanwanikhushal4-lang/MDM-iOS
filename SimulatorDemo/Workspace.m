#import <UIKit/UIKit.h>
#import <TargetConditionals.h>
#if !TARGET_OS_SIMULATOR
#error This demonstration is built only for iOS Simulator.
#endif

UIViewController *VeloxBlockNoticeController(void);

static NSDictionary *names(void) {
    return [NSBundle.mainBundle objectForInfoDictionaryKey:@"DemoShares"];
}
static NSArray<NSString *> *roles(void) { return [names().allKeys sortedArrayUsingSelector:@selector(compare:)]; }
static NSURL *document(NSString *name) {
    NSURL *dir = [NSFileManager.defaultManager URLsForDirectory:NSDocumentDirectory inDomains:NSUserDomainMask].firstObject;
    return [dir URLByAppendingPathComponent:name];
}

@interface Workspace : UIViewController
@property(nonatomic, copy) NSString *role;
@property(nonatomic, strong) UIStackView *stack;
@property(nonatomic, strong) UILabel *notice;
@property(nonatomic, copy) NSDictionary *policy;
@property(nonatomic, strong) NSTimer *monitor;
@property(nonatomic) BOOL didRunLaunchAction;
- (void)handle:(NSURL *)url;
@end

@implementation Workspace
- (UILabel *)label:(NSString *)text style:(UIFontTextStyle)style {
    UILabel *label = [UILabel new];
    label.font = [UIFont preferredFontForTextStyle:style];
    label.adjustsFontForContentSizeCategory = YES;
    label.numberOfLines = 0;
    label.text = text;
    return label;
}
- (void)loadView {
    [super loadView];
    self.role = [NSBundle.mainBundle objectForInfoDictionaryKey:@"DemoRole"];
    self.view.backgroundColor = UIColor.systemGroupedBackgroundColor;
    UIScrollView *scroll = [UIScrollView new];
    self.stack = [UIStackView new];
    self.stack.axis = UILayoutConstraintAxisVertical;
    self.stack.spacing = 16;
    scroll.translatesAutoresizingMaskIntoConstraints = NO;
    self.stack.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:scroll];
    [scroll addSubview:self.stack];
    [NSLayoutConstraint activateConstraints:@[
        [scroll.topAnchor constraintEqualToAnchor:self.view.safeAreaLayoutGuide.topAnchor],
        [scroll.bottomAnchor constraintEqualToAnchor:self.view.safeAreaLayoutGuide.bottomAnchor],
        [scroll.leadingAnchor constraintEqualToAnchor:self.view.leadingAnchor],
        [scroll.trailingAnchor constraintEqualToAnchor:self.view.trailingAnchor],
        [self.stack.topAnchor constraintEqualToAnchor:scroll.contentLayoutGuide.topAnchor constant:36],
        [self.stack.bottomAnchor constraintEqualToAnchor:scroll.contentLayoutGuide.bottomAnchor constant:-32],
        [self.stack.leadingAnchor constraintEqualToAnchor:scroll.contentLayoutGuide.leadingAnchor constant:24],
        [self.stack.trailingAnchor constraintEqualToAnchor:scroll.contentLayoutGuide.trailingAnchor constant:-24],
        [self.stack.widthAnchor constraintEqualToAnchor:scroll.frameLayoutGuide.widthAnchor constant:-48]
    ]];
    [self refresh:YES];
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(active:) name:UIApplicationDidBecomeActiveNotification object:nil];
    [NSNotificationCenter.defaultCenter addObserver:self selector:@selector(inactive:) name:UIApplicationWillResignActiveNotification object:nil];
}
- (void)active:(NSNotification *)note {
    [self refresh:NO];
    [self.monitor invalidate];
    __weak Workspace *weakSelf = self;
    self.monitor = [NSTimer scheduledTimerWithTimeInterval:0.5 repeats:YES block:^(NSTimer *timer){ [weakSelf refresh:NO]; }];
    if (!self.didRunLaunchAction) {
        self.didRunLaunchAction = YES;
        NSString *target = [NSUserDefaults.standardUserDefaults stringForKey:@"SendDemoSampleTo"];
        if (target && [roles() containsObject:target]) [self sendTo:target];
    }
}
- (void)inactive:(NSNotification *)note { [self.monitor invalidate]; self.monitor = nil; }
- (void)refresh:(BOOL)force {
    NSDictionary *next = [NSDictionary dictionaryWithContentsOfURL:document(@"VeloxPolicy.plist")];
    if (!force && [self.policy isEqual:next ?: @{}]) return;
    self.policy = next ?: @{};
    for (UIView *item in self.stack.arrangedSubviews) { [item removeFromSuperview]; }
    [self.stack addArrangedSubview:[self label:names()[self.role] style:UIFontTextStyleLargeTitle]];
    self.notice = [self label:@"" style:UIFontTextStyleBody];
    if (!next || ![next[@"canOpen"] boolValue]) {
        [self.stack addArrangedSubview:[self label:next ? @"Access blocked by IT" : @"Waiting for demo policy" style:UIFontTextStyleTitle2]];
    } else {
        [self.stack addArrangedSubview:[self label:[self.role isEqual:@"personal"] ? @"Personal note.txt" : @"Project brief.txt" style:UIFontTextStyleTitle2]];
        [self.stack addArrangedSubview:[self label:[self sample] style:UIFontTextStyleBody]];
        for (NSString *target in roles()) {
            if ([target isEqual:self.role]) continue;
            UIButtonConfiguration *config = [UIButtonConfiguration tintedButtonConfiguration];
            config.title = [@"Send to " stringByAppendingString:names()[target]];
            config.buttonSize = UIButtonConfigurationSizeLarge;
            __weak Workspace *weakSelf = self;
            UIButton *button = [UIButton buttonWithConfiguration:config primaryAction:[UIAction actionWithHandler:^(UIAction *action){
                [weakSelf sendTo:target];
            }]];
            [self.stack addArrangedSubview:button];
        }
        NSString *received = [NSString stringWithContentsOfURL:document(@"Received.txt") encoding:NSUTF8StringEncoding error:nil];
        if (received) {
            [self.stack addArrangedSubview:[self label:@"Received document" style:UIFontTextStyleHeadline]];
            [self.stack addArrangedSubview:[self label:received style:UIFontTextStyleBody]];
        }
    }
    [self.stack addArrangedSubview:self.notice];
    if (!UIAccessibilityIsReduceMotionEnabled()) {
        self.stack.alpha = 0.4;
        [UIView animateWithDuration:0.22 delay:0 options:UIViewAnimationOptionBeginFromCurrentState | UIViewAnimationOptionAllowUserInteraction animations:^{ self.stack.alpha = 1; } completion:nil];
    }
}
- (NSString *)sample {
    NSString *prefix = [self.role isEqual:@"personal"] ? @"Personal sample" : @"Velox work sample";
    return [NSString stringWithFormat:@"%@ · %@", prefix, [NSBundle.mainBundle objectForInfoDictionaryKey:@"DemoSample"]];
}
- (BOOL)allowsFrom:(NSString *)source to:(NSString *)target {
    if (![self.policy[@"canOpen"] boolValue]) return NO;
    if ([source isEqual:target]) return NO;
    if ([target isEqual:@"personal"]) return [self.policy[@"workToPersonal"] boolValue];
    if ([source isEqual:@"personal"]) return [self.policy[@"personalToWork"] boolValue];
    return YES;
}
- (void)result:(NSString *)text {
    self.notice.text = text;
    [text writeToURL:document(@"LastAction.txt") atomically:YES encoding:NSUTF8StringEncoding error:nil];
    UIAccessibilityPostNotification(UIAccessibilityAnnouncementNotification, text);
}
- (void)sendTo:(NSString *)target {
    [self refresh:NO];
    if (![roles() containsObject:target]) return;
    if (![self allowsFrom:self.role to:target]) {
        [self result:[NSString stringWithFormat:@"Policy blocked sharing to %@.", names()[target]]];
        return;
    }
    NSURLComponents *link = [NSURLComponents new];
    link.scheme = [@"veloxdemo-" stringByAppendingString:target];
    link.host = @"receive";
    link.queryItems = @[[NSURLQueryItem queryItemWithName:@"from" value:self.role],
                        [NSURLQueryItem queryItemWithName:@"document" value:[self sample]]];
    [UIApplication.sharedApplication openURL:link.URL options:@{} completionHandler:^(BOOL opened) {
        [self result:opened ? @"Opened the receiving app." : @"The receiving app is unavailable."];
    }];
}
- (void)handle:(NSURL *)url {
    [self loadViewIfNeeded];
    [self refresh:NO];
    NSURLComponents *link = [NSURLComponents componentsWithURL:url resolvingAgainstBaseURL:NO];
    if ([link.host isEqual:@"receive"]) {
        NSMutableDictionary *query = [NSMutableDictionary dictionary];
        for (NSURLQueryItem *item in link.queryItems) if (item.value) query[item.name] = item.value;
        NSString *source = query[@"from"], *text = query[@"document"];
        if (![roles() containsObject:source] || ![self allowsFrom:source to:self.role]) {
            [self result:@"Incoming document blocked by policy."];
        } else if (text.length && text.length <= 512 && [text writeToURL:document(@"Received.txt") atomically:YES encoding:NSUTF8StringEncoding error:nil]) {
            [self refresh:YES];
            [self result:[NSString stringWithFormat:@"Received from %@.", names()[source]]];
        }
    }
}
@end

@interface Delegate : UIResponder <UIApplicationDelegate>
@property(nonatomic, strong) UIWindow *window;
@end
@implementation Delegate
- (BOOL)application:(UIApplication *)app didFinishLaunchingWithOptions:(NSDictionary *)options {
    self.window = [[UIWindow alloc] initWithFrame:UIScreen.mainScreen.bounds];
    NSString *role = [NSBundle.mainBundle objectForInfoDictionaryKey:@"DemoRole"];
    self.window.rootViewController = [role isEqualToString:@"notice"] ? VeloxBlockNoticeController() : [Workspace new];
    [self.window makeKeyAndVisible];
    return YES;
}
- (BOOL)application:(UIApplication *)app openURL:(NSURL *)url options:(NSDictionary *)options {
    if (![self.window.rootViewController isKindOfClass:Workspace.class]) return NO;
    [(Workspace *)self.window.rootViewController handle:url];
    return YES;
}
@end

int main(int argc, char **argv) {
    @autoreleasepool { return UIApplicationMain(argc, argv, nil, NSStringFromClass(Delegate.class)); }
}
