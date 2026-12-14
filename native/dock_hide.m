// Keeps 香篆 in the menu bar only, or in the Dock, following the app's
// `hideDockIcon` storage key. nsh's runner calls
// `-[NSApplication setActivationPolicy:]` with nsh.json's policy; this swizzle
// replaces that policy with Accessory while hiding is on and Regular while it
// is off, and toggles live via a kqueue vnode watcher on the app's storage.json
// (default: hidden, also absent the key).
//
// It also owns the rest lock. The host writes `restActive` and `restLock`
// into the same storage file. While `restLock` is "1" the dylib raises the
// rest windows above the menu bar, disables app switching and swallows
// keyboard/mouse events; when `restActive` drops it restores the options and
// the window levels and activates the app that was in front before the rest.
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <fcntl.h>
#import <math.h>
#import <objc/runtime.h>
#import <stdlib.h>
#import <sys/stat.h>

static NSString *bundleId;
static NSString *prefDir;
static NSString *prefPath;
static BOOL hideDock = YES;
static NSTimer *restTimer;
static dispatch_source_t dirSource;
static dispatch_source_t fileSource;
static ino_t watchedInode = 0;
static BOOL hasLastStat = NO;
static struct stat lastStat;

// MARK: Input activity

// Publish timestamps separately from nsh's storage.json. Record the most
// recent completed idle interval so the host can still see it after wake.
//
// The threshold is deliberately short: the host owns the pause and reset
// thresholds (they are user settings), and computes them from the idle start
// this file reports. Publishing late would make it notice the pause late.
static void publishInputActivity(void) {
  static double lastInputAt, lastSampleAt, lastInputOnClock;
  static NSArray *lastAway;
  static double publishedSince;
  static BOOL pendingWrite;
  static BOOL hadSample;
  const double idleThreshold = 20 * 1000;
  double at = NSDate.date.timeIntervalSince1970 * 1000.0;
  double uptime = NSProcessInfo.processInfo.systemUptime * 1000.0;
  double idle = CGEventSourceSecondsSinceLastEventType(kCGEventSourceStateHIDSystemState,
                                                       kCGAnyInputEventType) * 1000.0;
  if (!isfinite(idle) || idle < 0) return;
  double inputOnClock = uptime - idle;
  BOOL inputChanged = !hadSample || inputOnClock > lastInputOnClock + 20;
  // If the device slept between samples, preserve the original wall-clock
  // start unless a new input event has actually been observed.
  if (inputChanged) {
    double inputAt = round(at - idle);
    if (hadSample && inputAt - lastInputAt >= idleThreshold) {
      lastAway = @[ @(lastInputAt), @(inputAt) ];
      pendingWrite = YES;
    }
    lastInputAt = inputAt;
    lastInputOnClock = inputOnClock;
  } else if (at < lastSampleAt) {
    lastInputAt = round(at - idle);
    lastAway = nil;
    pendingWrite = YES;
  }
  // Send the last input time shortly before the threshold so the host can
  // still pause on time if its own threshold sits right at it. Active input
  // does not write to disk.
  double idleSince = at - lastInputAt >= idleThreshold - 1000 ? lastInputAt : 0;
  pendingWrite = pendingWrite || !hadSample || idleSince != publishedSince;
  lastSampleAt = at;
  if (!pendingWrite) return;
  NSString *directory = [prefPath.stringByDeletingLastPathComponent stringByAppendingPathComponent:@"input-activity"];
  if (!hadSample) {
    [NSFileManager.defaultManager createDirectoryAtPath:directory
                           withIntermediateDirectories:YES attributes:nil error:NULL];
  }
  hadSample = YES;
  NSString *path = [directory stringByAppendingPathComponent:@"snapshot.json"];
  NSDictionary *state = @{
    @"idleSince": idleSince ? @(idleSince) : NSNull.null,
    @"lastAway": lastAway ?: NSNull.null
  };
  NSData *data = [NSJSONSerialization dataWithJSONObject:state options:0 error:NULL];
  pendingWrite = ![data writeToFile:path options:NSDataWritingAtomic error:NULL];
  if (!pendingWrite) publishedSince = idleSince;
}
// MARK: Dock policy

static BOOL (*origSetPolicy)(id, SEL, NSInteger);

static NSDictionary *readStorage(void) {
  NSData *data = [NSData dataWithContentsOfFile:prefPath];
  if (!data) return nil;
  id value = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
  return [value isKindOfClass:NSDictionary.class] ? value : nil;
}

static void applyPolicy(void) {
  NSApplication *app = NSApplication.sharedApplication;
  NSInteger policy = hideDock ? NSApplicationActivationPolicyAccessory
                              : NSApplicationActivationPolicyRegular;
  if (origSetPolicy) origSetPolicy(app, @selector(setActivationPolicy:), policy);
}

static void refreshDock(NSDictionary *storage) {
  if (!storage) return;
  id value = storage[@"hideDockIcon"];
  BOOL next = !([value isKindOfClass:NSString.class] && [value isEqualToString:@"0"]);
  if (next == hideDock) return;
  hideDock = next;
  dispatch_async(dispatch_get_main_queue(), ^{
    applyPolicy();
  });
}

static BOOL swizzledSetPolicy(id self, SEL _cmd, NSInteger policy) {
  (void)policy;
  return origSetPolicy(self, _cmd, hideDock ? NSApplicationActivationPolicyAccessory
                                            : NSApplicationActivationPolicyRegular);
}

// MARK: Rest lock

static BOOL lockApplied = NO;
static BOOL lockSuppressed = NO;
static BOOL restActive = NO;
static BOOL restWantsLock = NO;
static BOOL restRevealOnMove = NO;
static BOOL blankCursorActive = NO;
static NSUInteger savedPresentationOptions = 0;
static NSTimeInterval lockStartedAt = 0;
static NSTimeInterval lastRaiseAt = 0;
static NSMapTable<NSWindow *, NSNumber *> *savedLevels;
static NSHashTable<NSWindow *> *enabledMouseMoves;
static NSMapTable<NSWindow *, NSNumber *> *savedBehaviors;
static id keyMonitor;
static id mouseMonitor;

static NSRunningApplication *lastFrontmost;
static NSRunningApplication *appBeforeOurs;
static NSTimeInterval oursActivatedAt = 0;
static NSRunningApplication *returnApp;

static NSTimeInterval uptime(void) {
  return NSProcessInfo.processInfo.systemUptime;
}

static BOOL isOurs(NSRunningApplication *app) {
  return app && app.processIdentifier == NSProcessInfo.processInfo.processIdentifier;
}

static BOOL isRestWindow(NSWindow *win) {
  if (!win.isVisible || win.isMiniaturized) return NO;
  if ([win.title containsString:@"休息"]) return YES;
  if (win.styleMask == NSWindowStyleMaskBorderless || win.level > NSNormalWindowLevel) {
    for (NSScreen *screen in NSScreen.screens) {
      NSRect frame = win.frame;
      NSRect screenFrame = screen.frame;
      if (fabs(NSWidth(frame) - NSWidth(screenFrame)) < 2.0 &&
          fabs(NSHeight(frame) - NSHeight(screenFrame)) < 60.0) {
        return YES;
      }
    }
  }
  return NO;
}

static BOOL hasVisibleRestWindow(void) {
  for (NSWindow *win in NSApplication.sharedApplication.windows) {
    if (isRestWindow(win)) return YES;
  }
  return NO;
}

// WebKit may not apply cursor:none until the first mouse move. Hide once
// when the blank window takes focus, then let the page manage interactions.
static void syncBlankCursor(void) {
  NSApplication *app = NSApplication.sharedApplication;
  BOOL active = restRevealOnMove && !lockSuppressed && app.isActive && isRestWindow(app.keyWindow);
  if (blankCursorActive == active) return;
  blankCursorActive = active;
  [NSCursor setHiddenUntilMouseMoves:active];
}

static void raiseRestWindows(void) {
  NSApplication *app = NSApplication.sharedApplication;
  NSTimeInterval now = uptime();
  BOOL force = !app.isActive || now - lastRaiseAt >= 1.0;
  for (NSWindow *win in app.windows) {
    if (!isRestWindow(win)) continue;
    if ([savedLevels objectForKey:win] == nil) {
      [savedLevels setObject:@(win.level) forKey:win];
      [savedBehaviors setObject:@(win.collectionBehavior) forKey:win];
      force = YES;
    }
    if (restRevealOnMove && !win.acceptsMouseMovedEvents) {
      [enabledMouseMoves addObject:win];
      win.acceptsMouseMovedEvents = YES;
    }
    win.level = NSScreenSaverWindowLevel;
    win.collectionBehavior |= NSWindowCollectionBehaviorCanJoinAllSpaces |
                              NSWindowCollectionBehaviorStationary |
                              NSWindowCollectionBehaviorFullScreenAuxiliary |
                              NSWindowCollectionBehaviorIgnoresCycle;
    if (force) [win orderFrontRegardless];
  }
  if (force) {
    lastRaiseAt = now;
    if (!app.isActive) [app activateIgnoringOtherApps:YES];
  }
}

static void installInputMonitors(void);
static void removeInputMonitors(void);
static void applyRestLock(BOOL on) {
  if (on == lockApplied) return;
  NSApplication *app = NSApplication.sharedApplication;
  if (on) {
    if (!hasVisibleRestWindow()) return;
    lockApplied = YES;
    lockStartedAt = uptime();
    lastRaiseAt = 0;
    savedPresentationOptions = app.presentationOptions;
    NSApplicationPresentationOptions options = savedPresentationOptions;
    options &= ~(NSApplicationPresentationAutoHideDock |
                 NSApplicationPresentationAutoHideMenuBar);
    options |= NSApplicationPresentationHideDock |
               NSApplicationPresentationHideMenuBar |
               NSApplicationPresentationDisableAppleMenu |
               NSApplicationPresentationDisableProcessSwitching |
               NSApplicationPresentationDisableHideApplication;
    [app activateIgnoringOtherApps:YES];
    app.presentationOptions = options;
    installInputMonitors();
    raiseRestWindows();
    return;
  }

  lockApplied = NO;
  removeInputMonitors();
  app.presentationOptions = savedPresentationOptions;
  for (NSWindow *win in savedLevels) {
    if (!win) continue;
    NSNumber *level = [savedLevels objectForKey:win];
    NSNumber *behavior = [savedBehaviors objectForKey:win];
    if (level) win.level = level.integerValue;
    if (behavior) win.collectionBehavior = behavior.unsignedIntegerValue;
  }
  for (NSWindow *win in enabledMouseMoves) win.acceptsMouseMovedEvents = NO;
  [enabledMouseMoves removeAllObjects];
  [savedLevels removeAllObjects];
  [savedBehaviors removeAllObjects];
}

static void captureReturnApp(void) {
  returnApp = nil;
  NSTimeInterval now = uptime();
  if (now - oursActivatedAt < 5.0 && appBeforeOurs && !appBeforeOurs.isTerminated &&
      !isOurs(appBeforeOurs)) {
    returnApp = appBeforeOurs;
    return;
  }
  NSRunningApplication *front = NSWorkspace.sharedWorkspace.frontmostApplication;
  if (front && !front.isTerminated && !isOurs(front)) {
    returnApp = front;
  } else if (lastFrontmost && !lastFrontmost.isTerminated && !isOurs(lastFrontmost)) {
    // The rest window may have taken focus before the activation notification
    // reached us; `lastFrontmost` still holds the app it took it from.
    returnApp = lastFrontmost;
  }
}

static void restoreReturnApp(void) {
  NSRunningApplication *target = returnApp;
  returnApp = nil;
  if (!target || target.isTerminated) return;
  // In soft mode the user may have switched away during the rest; leave that
  // app alone instead of pulling focus back to where the rest started. The
  // activation waits a run loop so the lock's presentation options are gone.
  dispatch_async(dispatch_get_main_queue(), ^{
    if (!isOurs(NSWorkspace.sharedWorkspace.frontmostApplication)) return;
    [target activateWithOptions:NSApplicationActivateAllWindows];
  });
}

static void installActivationTracking(void) {
  lastFrontmost = NSWorkspace.sharedWorkspace.frontmostApplication;
  [[NSWorkspace sharedWorkspace].notificationCenter
      addObserverForName:NSWorkspaceDidActivateApplicationNotification
                  object:nil
                   queue:NSOperationQueue.mainQueue
              usingBlock:^(NSNotification *note) {
                NSRunningApplication *app = note.userInfo[NSWorkspaceApplicationKey];
                if (!app) return;
                if (isOurs(app)) {
                  if (lastFrontmost && !isOurs(lastFrontmost)) appBeforeOurs = lastFrontmost;
                  oursActivatedAt = uptime();
                }
                lastFrontmost = app;
              }];
}

static void installInputMonitors(void) {
  if (!keyMonitor) {
    NSEventMask keyMask = NSEventMaskKeyDown | NSEventMaskKeyUp |
                          NSEventMaskFlagsChanged | NSEventMaskSystemDefined;
    keyMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:keyMask
                                                       handler:^NSEvent *(NSEvent *event) {
                                                         return lockApplied ? nil : event;
                                                       }];
  }
  if (!mouseMonitor) {
    NSEventMask mouseMask = NSEventMaskLeftMouseDown | NSEventMaskLeftMouseUp |
                            NSEventMaskRightMouseDown | NSEventMaskRightMouseUp |
                            NSEventMaskOtherMouseDown | NSEventMaskOtherMouseUp |
                            NSEventMaskLeftMouseDragged | NSEventMaskRightMouseDragged |
                            NSEventMaskOtherMouseDragged | NSEventMaskMouseMoved |
                            NSEventMaskScrollWheel | NSEventMaskTabletPoint |
                            NSEventMaskTabletProximity | NSEventMaskGesture |
                            NSEventMaskMagnify | NSEventMaskSwipe | NSEventMaskRotate |
                            NSEventMaskBeginGesture | NSEventMaskEndGesture |
                            NSEventMaskCursorUpdate | NSEventMaskMouseEntered |
                            NSEventMaskMouseExited;
    mouseMonitor = [NSEvent addLocalMonitorForEventsMatchingMask:mouseMask
                                                         handler:^NSEvent *(NSEvent *event) {
                                                           if (!lockApplied) return event;
                                                           // Only the blank rest page may reveal its clock.
                                                           if (restRevealOnMove && event.type == NSEventTypeMouseMoved &&
                                                               isRestWindow(event.window)) return event;
                                                           return nil;
                                                         }];
  }
}

static void removeInputMonitors(void) {
  if (keyMonitor) {
    [NSEvent removeMonitor:keyMonitor];
    keyMonitor = nil;
  }
  if (mouseMonitor) {
    [NSEvent removeMonitor:mouseMonitor];
    mouseMonitor = nil;
  }
}

static void maintainRestState(void) {
  if (!restActive) return;
  NSTimeInterval now = uptime();

  // A stuck rest must never trap the desktop: the longest configured rest is
  // 120 s plus the page's ~7 s outro (12 s fallback), so five minutes is a
  // safe ceiling.
  if (lockApplied && now - lockStartedAt > 300.0) {
    applyRestLock(NO);
    lockSuppressed = YES;
  }
  if (lockApplied && !hasVisibleRestWindow()) applyRestLock(NO);

  if (restWantsLock && !lockApplied && !lockSuppressed) {
    if (hasVisibleRestWindow()) applyRestLock(YES);
  } else if (!restWantsLock && lockApplied) {
    applyRestLock(NO);
  }

  if (lockApplied) raiseRestWindows();
  syncBlankCursor();
}

static void updateRestTimer(void) {
  if (!restActive) {
    if (restTimer) {
      [restTimer invalidate];
      restTimer = nil;
    }
    return;
  }
  if (restTimer) return;
  restTimer = [NSTimer timerWithTimeInterval:0.15
                                     repeats:YES
                                       block:^(NSTimer *timer) {
                                         (void)timer;
                                         maintainRestState();
                                       }];
  restTimer.tolerance = 0.05;
  [[NSRunLoop mainRunLoop] addTimer:restTimer forMode:NSRunLoopCommonModes];
}

static void refreshRest(NSDictionary *storage) {
  if (!storage) return;
  id activeValue = storage[@"restActive"];
  id lockValue = storage[@"restLock"];
  BOOL active = [activeValue isKindOfClass:NSString.class] && [activeValue isEqualToString:@"1"];
  BOOL wantsLock = [lockValue isKindOfClass:NSString.class] && [lockValue isEqualToString:@"1"];

  restRevealOnMove = active && [@"1" isEqual:storage[@"restRevealOnMove"]];

  if (active && !restActive) {
    restActive = YES;
    lockSuppressed = NO;
    captureReturnApp();
  }

  if (!active) {
    syncBlankCursor();
    if (restActive) {
      restActive = NO;
      if (lockApplied) applyRestLock(NO);
      restoreReturnApp();
    } else if (lockApplied) {
      applyRestLock(NO);
    }
    restWantsLock = NO;
    updateRestTimer();
    return;
  }

  restWantsLock = wantsLock;
  maintainRestState();
  updateRestTimer();
}

static void syncFromStorage(void) {
  struct stat st;
  if (stat(prefPath.UTF8String, &st) != 0) return;
  if (hasLastStat && st.st_ino == lastStat.st_ino && st.st_size == lastStat.st_size &&
      st.st_mtimespec.tv_sec == lastStat.st_mtimespec.tv_sec &&
      st.st_mtimespec.tv_nsec == lastStat.st_mtimespec.tv_nsec) {
    return;
  }
  NSDictionary *storage = readStorage();
  if (!storage) return;
  lastStat = st;
  hasLastStat = YES;
  refreshDock(storage);
  refreshRest(storage);
}

static void watchStorageFile(void) {
  if (fileSource) {
    dispatch_source_cancel(fileSource);
    fileSource = nil;
  }
  watchedInode = 0;

  int fd = open(prefPath.UTF8String, O_EVTONLY);
  if (fd < 0) return;
  struct stat st;
  if (fstat(fd, &st) == 0) watchedInode = st.st_ino;

  dispatch_source_t src = dispatch_source_create(
      DISPATCH_SOURCE_TYPE_VNODE, (uintptr_t)fd,
      DISPATCH_VNODE_WRITE | DISPATCH_VNODE_EXTEND | DISPATCH_VNODE_ATTRIB |
          DISPATCH_VNODE_DELETE | DISPATCH_VNODE_RENAME,
      dispatch_get_main_queue());
  if (!src) {
    close(fd);
    return;
  }
  dispatch_source_set_cancel_handler(src, ^{
    close(fd);
  });
  dispatch_source_set_event_handler(src, ^{
    unsigned long flags = dispatch_source_get_data(src);
    if (flags & (DISPATCH_VNODE_DELETE | DISPATCH_VNODE_RENAME)) {
      watchStorageFile();
    }
    syncFromStorage();
  });
  fileSource = src;
  dispatch_resume(src);
}

static BOOL installStorageWatcher(void) {
  [[NSFileManager defaultManager] createDirectoryAtPath:prefDir
                            withIntermediateDirectories:YES
                                             attributes:nil
                                                  error:nil];
  int dirFd = open(prefDir.UTF8String, O_EVTONLY);
  if (dirFd < 0) return NO;

  dispatch_source_t src = dispatch_source_create(
      DISPATCH_SOURCE_TYPE_VNODE, (uintptr_t)dirFd, DISPATCH_VNODE_WRITE, dispatch_get_main_queue());
  if (!src) {
    close(dirFd);
    return NO;
  }
  dispatch_source_set_cancel_handler(src, ^{
    close(dirFd);
  });
  dispatch_source_set_event_handler(src, ^{
    struct stat st;
    if (!fileSource || (stat(prefPath.UTF8String, &st) == 0 && st.st_ino != watchedInode)) {
      watchStorageFile();
    }
    syncFromStorage();
  });
  dirSource = src;
  dispatch_resume(src);
  watchStorageFile();
  return YES;
}

// MARK: Install

__attribute__((constructor)) static void install(void) {
  // Already loaded by Launch Services. Child tools such as codesign would
  // resolve @executable_path relative to themselves and abort before main.
  unsetenv("DYLD_INSERT_LIBRARIES");

  Method method = class_getInstanceMethod([NSApplication class], @selector(setActivationPolicy:));
  if (method) {
    origSetPolicy = (void *)method_setImplementation(method, (IMP)swizzledSetPolicy);
  }

  bundleId = [[NSBundle mainBundle] bundleIdentifier];
  if (bundleId.length == 0) bundleId = @"com.iwangjie.xiangzhuan";
  prefDir = [NSHomeDirectory()
      stringByAppendingPathComponent:[NSString stringWithFormat:@"Library/Application Support/%@", bundleId]];
  prefPath = [prefDir stringByAppendingPathComponent:@"storage.json"];

  enabledMouseMoves = [NSHashTable weakObjectsHashTable];
  savedLevels = [NSMapTable weakToStrongObjectsMapTable];
  savedBehaviors = [NSMapTable weakToStrongObjectsMapTable];

  // The runner calls setActivationPolicy before any run loop; keep Accessory
  // from the start, then follow the stored preferences once the app is up.
  dispatch_async(dispatch_get_main_queue(), ^{
    installActivationTracking();

    NSDictionary *initial = readStorage();
    if (initial) {
      id value = initial[@"hideDockIcon"];
      hideDock = !([value isKindOfClass:NSString.class] && [value isEqualToString:@"0"]);
    }
    applyPolicy();
    syncFromStorage();

    publishInputActivity();
    NSTimer *activityTimer = [NSTimer timerWithTimeInterval:1.0
                                                 repeats:YES
                                                   block:^(NSTimer *timer) {
                                                     (void)timer;
                                                     publishInputActivity();
                                                   }];
    activityTimer.tolerance = 0.5;
    [[NSRunLoop mainRunLoop] addTimer:activityTimer forMode:NSRunLoopCommonModes];

    if (!installStorageWatcher()) {
      NSTimer *fallback = [NSTimer timerWithTimeInterval:1.0
                                                 repeats:YES
                                                   block:^(NSTimer *timer) {
                                                     (void)timer;
                                                     syncFromStorage();
                                                   }];
      fallback.tolerance = 0.25;
      [[NSRunLoop mainRunLoop] addTimer:fallback forMode:NSRunLoopCommonModes];
    }
  });
}
