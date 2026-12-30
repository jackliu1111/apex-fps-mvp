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
    apexMenuAction(self.handle, APEX_MENU_TAG_QUIT);
    return NSTerminateNow;
}

+ (void)stopMenu {
    ApexMenuController *controller = (ApexMenuController *)NSApp.delegate;
    [controller.menu cancelTracking];
    if (NSApp.modalWindow) [NSApp stopModalWithCode:NSModalResponseCancel];
    // Leave any nested alert or menu loop before stopping NSApp.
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
    item.tag = tag;
    item.enabled = tag == APEX_MENU_TAG_SUBMENU || tag > 0;
    if (tag == APEX_MENU_TAG_SUBMENU) {
        item.submenu = [[[NSMenu alloc] initWithTitle:item.title] autorelease];
        item.submenu.autoenablesItems = NO;
    } else if (tag > 0) {
        item.target = NSApp.delegate;
        item.action = @selector(performAction:);
    }
    return item.submenu;
}

void apexMenuMessage(const char *message) {
    @autoreleasepool {
        // Directory picks and cache operations finish on a Go worker thread.
        NSString *body = @(message);
        dispatch_async(dispatch_get_main_queue(), ^{
            NSAlert *alert = [[[NSAlert alloc] init] autorelease];
            alert.messageText = @"Apex 桌面助手";
            alert.informativeText = body;
            [alert addButtonWithTitle:@"好"];
            [NSApp activateIgnoringOtherApps:YES];
            [alert runModal];
        });
    }
}
