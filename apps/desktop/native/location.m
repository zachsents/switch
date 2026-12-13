// One foreground fix, never a location stream. Keep only a recent, coarse fix.
#import <AppKit/AppKit.h>
#import <CoreLocation/CoreLocation.h>

@interface MessagePlace : NSObject <CLLocationManagerDelegate>
@property(nonatomic,strong) CLLocationManager *manager;
@property(nonatomic,strong) CLLocation *fix;
@end

@implementation MessagePlace
- (void)locationManagerDidChangeAuthorization:(CLLocationManager *)manager {
    self.fix = nil;
    if (manager.authorizationStatus == kCLAuthorizationStatusAuthorizedAlways && NSApp.active)
        [manager requestLocation];
}
- (void)locationManager:(CLLocationManager *)manager didFailWithError:(NSError *)error {
    self.fix = nil;
}
- (void)locationManager:(CLLocationManager *)manager didUpdateLocations:(NSArray<CLLocation *> *)locations {
    self.fix = locations.lastObject;
}
@end

bool message_place(double *lat, double *lon) {
    if (!NSThread.isMainThread || !NSApp.active) return false;
    static MessagePlace *place;
    if (!place) {
        place = [MessagePlace new];
        place.manager = [CLLocationManager new];
        place.manager.desiredAccuracy = kCLLocationAccuracyKilometer;
        place.manager.delegate = place;
        if (place.manager.authorizationStatus == kCLAuthorizationStatusNotDetermined)
            [place.manager requestWhenInUseAuthorization];
        return false;
    }
    if (place.manager.authorizationStatus != kCLAuthorizationStatusAuthorizedAlways) return false;
    CLLocation *fix = place.fix;
    if (!fix || fabs(fix.timestamp.timeIntervalSinceNow) > 300 || fix.horizontalAccuracy < 0 || fix.horizontalAccuracy > 3000) {
        [place.manager requestLocation];
        return false;
    }
    *lat = round(fix.coordinate.latitude * 100) / 100;
    *lon = round(fix.coordinate.longitude * 100) / 100;
    return true;
}
