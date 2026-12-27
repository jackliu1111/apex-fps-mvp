//go:build darwin && cgo && desktop_menu

#import <AppKit/AppKit.h>
#import "tray_darwin.h"

@interface ApexMenuController : NSObject <NSMenuDelegate, NSApplicationDelegate>
@property(nonatomic) uintptr_t handle;
@property(nonatomic, assign) NSMenu *menu;
@end

@implementation ApexMenuController
- (void)menuNeedsUpdate:(NSMenu *)menu {
    [menu removeAllItems];
    apexMenuPopulate(self.handle, menu);
}

- (void)performAction:(NSMenuItem *)item {
    apexMenuAction(self.handle, (int)item.tag);
}

- (NSApplicationTerminateReply)applicationShouldTerminate:(NSApplication *)sender {
    // The callback closes the server and its queues before returning.
    apexMenuAction(self.handle, 0);
    return NSTerminateNow;
}

+ (void)stopMenu {
    ApexMenuController *controller = (ApexMenuController *)NSApp.delegate;
    [controller.menu cancelTracking];
    if (NSApp.modalWindow) [NSApp stopModalWithCode:NSModalResponseCancel];
    // Leave any nested confirmation or menu loop before stopping NSApp.
    [self performSelector:@selector(stopApplication) withObject:nil afterDelay:0];
}

+ (void)stopApplication {
    [NSApp stop:nil];
    // -stop: takes effect after the current event. Wake an idle event loop.
    [NSApp postEvent:[NSEvent otherEventWithType:NSEventTypeApplicationDefined
                        location:NSZeroPoint modifierFlags:0 timestamp:0 windowNumber:0
                        context:nil subtype:0 data1:0 data2:0] atStart:YES];
}
@end

void apexMenuRun(uintptr_t handle, const char *tooltip) {
    @autoreleasepool {
        NSApplication *app = [NSApplication sharedApplication];
        [app setActivationPolicy:NSApplicationActivationPolicyAccessory];
        ApexMenuController *controller = [[ApexMenuController alloc] init];
        controller.handle = handle;
        app.delegate = controller;

        NSStatusBar *bar = NSStatusBar.systemStatusBar;
        NSStatusItem *item = [bar statusItemWithLength:NSVariableStatusItemLength];
        item.button.toolTip = @(tooltip);
        if (@available(macOS 11.0, *)) {
            item.button.image = [NSImage imageWithSystemSymbolName:@"scissors"
                                         accessibilityDescription:@(tooltip)];
        }
        if (!item.button.image) item.button.title = @"Apex";
        NSMenu *menu = [[NSMenu alloc] initWithTitle:@"Apex 桌面助手"];
        menu.autoenablesItems = NO;
        menu.delegate = controller;
        controller.menu = menu;
        [controller menuNeedsUpdate:menu];
        item.menu = menu;
        [app run];

        [bar removeStatusItem:item];
        app.delegate = nil;
        [menu release];
        [controller release];
    }
}

void apexMenuStop(void) {
    @autoreleasepool {
        [ApexMenuController performSelectorOnMainThread:@selector(stopMenu)
            withObject:nil waitUntilDone:NO
            modes:@[NSDefaultRunLoopMode, NSModalPanelRunLoopMode, NSEventTrackingRunLoopMode]];
    }
}

void *apexMenuAdd(void *parent, const char *title, int tag) {
    NSMenu *menu = parent;
    if (!*title) {
        [menu addItem:NSMenuItem.separatorItem];
        return NULL;
    }
    NSMenuItem *item = [menu addItemWithTitle:@(title) action:NULL keyEquivalent:@""];
    item.enabled = tag != 0;
    if (tag < 0) {
        item.submenu = [[[NSMenu alloc] initWithTitle:item.title] autorelease];
        item.submenu.autoenablesItems = NO;
    } else if (tag > 0) {
        item.target = NSApp.delegate;
        item.action = @selector(performAction:);
        item.tag = tag;
    }
    return item.submenu;
}

static BOOL showAlert(NSString *title, NSString *message, NSString *confirm) {
    NSAlert *alert = [[[NSAlert alloc] init] autorelease];
    alert.messageText = title;
    alert.informativeText = message;
    [alert addButtonWithTitle:confirm.length ? @"返回" : @"好"];
    if (confirm.length) {
        alert.alertStyle = NSAlertStyleWarning;
        NSButton *action = [alert addButtonWithTitle:confirm];
        if (@available(macOS 11.0, *)) action.hasDestructiveAction = YES;
    }
    [NSApp activateIgnoringOtherApps:YES];
    return [alert runModal] == NSAlertSecondButtonReturn;
}

int apexMenuAlert(const char *title, const char *message, const char *confirm) {
    @autoreleasepool {
        if (*confirm) return showAlert(@(title), @(message), @(confirm));
        // A picker or disk operation can finish on a Go worker thread.
        NSString *heading = @(title), *body = @(message);
        dispatch_async(dispatch_get_main_queue(), ^{
            showAlert(heading, body, nil);
        });
        return 0;
    }
}
