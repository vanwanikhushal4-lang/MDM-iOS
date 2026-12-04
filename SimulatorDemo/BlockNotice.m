#import <UIKit/UIKit.h>
#import <TargetConditionals.h>

#if !TARGET_OS_SIMULATOR
#error This notice is built only for iOS Simulator.
#endif

@interface VeloxBlockNotice : UIViewController
@property(nonatomic, strong) UIImageView *symbol;
@property(nonatomic, strong) UIStackView *message;
@end

@implementation VeloxBlockNotice

- (UIStatusBarStyle)preferredStatusBarStyle {
    return UIStatusBarStyleLightContent;
}

- (UILabel *)label:(NSString *)text style:(UIFontTextStyle)style color:(UIColor *)color {
    UILabel *label = [UILabel new];
    label.text = text;
    label.font = [UIFont preferredFontForTextStyle:style];
    label.adjustsFontForContentSizeCategory = YES;
    label.textColor = color;
    label.numberOfLines = 0;
    return label;
}

- (void)viewDidLoad {
    [super viewDidLoad];
    UIColor *green = [UIColor colorWithRed:0.77 green:0.91 blue:0.52 alpha:1];
    UIColor *white = [UIColor colorWithRed:0.97 green:0.98 blue:0.94 alpha:1];
    UIColor *muted = [UIColor colorWithRed:0.72 green:0.79 blue:0.74 alpha:1];
    self.view.backgroundColor = [UIColor colorWithRed:0.06 green:0.14 blue:0.11 alpha:1];

    UIScrollView *scroll = [UIScrollView new];
    scroll.translatesAutoresizingMaskIntoConstraints = NO;
    [self.view addSubview:scroll];
    UIStackView *content = [UIStackView new];
    content.axis = UILayoutConstraintAxisVertical;
    content.alignment = UIStackViewAlignmentLeading;
    content.spacing = 24;
    content.translatesAutoresizingMaskIntoConstraints = NO;
    [scroll addSubview:content];

    UILabel *context = [self label:@"App access · Simulator demo" style:UIFontTextStyleSubheadline color:muted];
    [content addArrangedSubview:context];
    [content setCustomSpacing:50 afterView:context];

    UIImageSymbolConfiguration *configuration =
        [UIImageSymbolConfiguration configurationWithPointSize:34 weight:UIImageSymbolWeightMedium];
    self.symbol = [[UIImageView alloc] initWithImage:[UIImage systemImageNamed:@"lock.shield.fill"
                                                              withConfiguration:configuration]];
    self.symbol.tintColor = green;
    self.symbol.backgroundColor = [green colorWithAlphaComponent:0.12];
    self.symbol.layer.cornerRadius = 23;
    self.symbol.contentMode = UIViewContentModeCenter;
    self.symbol.isAccessibilityElement = NO;
    [content addArrangedSubview:self.symbol];

    NSString *app = [NSUserDefaults.standardUserDefaults stringForKey:@"VeloxBlockedApp"];
    NSString *title = app.length ? @"Blocked by Velox MDM" : @"Velox MDM";
    NSString *description = app.length
        ? [NSString stringWithFormat:@"%@ is blocked by your organization’s app access policy.", app]
        : @"Open a restricted app from the demo controls to see its policy notice.";
    UILabel *heading = [self label:title style:UIFontTextStyleLargeTitle color:white];
    heading.accessibilityTraits |= UIAccessibilityTraitHeader;
    UILabel *detail = [self label:description style:UIFontTextStyleTitle3 color:muted];
    self.message = [[UIStackView alloc] initWithArrangedSubviews:@[heading, detail]];
    self.message.axis = UILayoutConstraintAxisVertical;
    self.message.spacing = 14;
    [content addArrangedSubview:self.message];

    UILayoutGuide *safeArea = self.view.safeAreaLayoutGuide;
    [NSLayoutConstraint activateConstraints:@[
        [scroll.topAnchor constraintEqualToAnchor:safeArea.topAnchor],
        [scroll.bottomAnchor constraintEqualToAnchor:safeArea.bottomAnchor],
        [scroll.leadingAnchor constraintEqualToAnchor:safeArea.leadingAnchor],
        [scroll.trailingAnchor constraintEqualToAnchor:safeArea.trailingAnchor],
        [content.topAnchor constraintEqualToAnchor:scroll.contentLayoutGuide.topAnchor constant:56],
        [content.bottomAnchor constraintEqualToAnchor:scroll.contentLayoutGuide.bottomAnchor constant:-40],
        [content.leadingAnchor constraintEqualToAnchor:scroll.contentLayoutGuide.leadingAnchor constant:30],
        [content.trailingAnchor constraintEqualToAnchor:scroll.contentLayoutGuide.trailingAnchor constant:-30],
        [content.widthAnchor constraintEqualToAnchor:scroll.frameLayoutGuide.widthAnchor constant:-60],
        [self.symbol.widthAnchor constraintEqualToConstant:72],
        [self.symbol.heightAnchor constraintEqualToConstant:72]
    ]];
}

- (void)viewWillAppear:(BOOL)animated {
    [super viewWillAppear:animated];
    if (UIAccessibilityIsReduceMotionEnabled()) return;
    self.symbol.alpha = 0;
    self.symbol.transform = CGAffineTransformMakeScale(0.82, 0.82);
    self.message.alpha = 0;
    self.message.transform = CGAffineTransformMakeTranslation(0, 14);
}

- (void)viewDidAppear:(BOOL)animated {
    [super viewDidAppear:animated];
    UIAccessibilityPostNotification(UIAccessibilityScreenChangedNotification, self.message.arrangedSubviews.firstObject);
    if (UIAccessibilityIsReduceMotionEnabled()) return;
    [UIView animateWithDuration:0.48 delay:0 usingSpringWithDamping:0.72 initialSpringVelocity:0
                        options:UIViewAnimationOptionBeginFromCurrentState | UIViewAnimationOptionAllowUserInteraction
                     animations:^{
        self.symbol.alpha = 1;
        self.symbol.transform = CGAffineTransformIdentity;
    } completion:nil];
    [UIView animateWithDuration:0.36 delay:0.05
                        options:UIViewAnimationOptionBeginFromCurrentState | UIViewAnimationOptionAllowUserInteraction
                     animations:^{
        self.message.alpha = 1;
        self.message.transform = CGAffineTransformIdentity;
    } completion:nil];
}
@end

UIViewController *VeloxBlockNoticeController(void) {
    return [VeloxBlockNotice new];
}
