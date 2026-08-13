/* eslint-disable max-len */
import LIFX_RAW from 'lifx-lan-client/src/lifx/products.json';
import HardwareInfo from './IHardwareInfo';

const LIFX = { products: LIFX_RAW[0].products };

import {cloneDeep} from 'lodash';

type ColorState = { hue: number; saturation: number; brightness: number; kelvin: number };
type WriteKey = 'hue' | 'saturation' | 'brightness' | 'kelvin';

// Collect writes for this long before sending a single SetColor packet.
// Scenes arrive as multiple characteristic writes; batching avoids order dependence.
const COALESCE_WINDOW_MS = 50;

// When a batch has both kelvin and hue/saturation (stale scene captures), pick a winner.
// true = temperature wins, false = color wins.
const PREFER_TEMPERATURE_IN_MIXED_WRITE = true;

export default class Bulb{
  private HardwareInfo?: HardwareInfo;

  // Last state reported by the bulb.
  private States = {
    color: { hue: 120, saturation: 0, brightness: 100, kelvin: 8994 } as ColorState,
    power: 0,
    label: '',
  };

  // Desired state; updated immediately by setters, sent to bulb after coalesce window.
  private Target: ColorState = { hue: 120, saturation: 0, brightness: 100, kelvin: 8994 };

  private TemperatureMode = true;

  private Pending = new Set<WriteKey>();
  private FlushTimer?: ReturnType<typeof setTimeout>;
  private LastSent?: ColorState;
  private CachedTemperatureColor?: { kelvin: number; hue: number; saturation: number };

  private FirmwareVersion = {
    majorVersion : 0,
    minorVersion : 0,
  };

  constructor(
    private readonly light,
    private readonly Settings,
    private readonly hap?,
  ){
  }

  public async Init(callback: (reachable: boolean) => void, error){
    this.setFirmwareVersion(() => {
      this.setHardwareInformation(() => {
        this.updateStates((reachable) => {
          callback(reachable);
        });
      }, err => {
        // Hardware info could not be retrieved (e.g. unknown device, timeout).
        // Log the error but continue so the plugin does not crash (#7, #22, #27, #34).
        error(err);
        this.updateStates((reachable) => {
          callback(reachable);
        });
      });
    }, err => {
      // Firmware version could not be retrieved – continue gracefully.
      error(err);
      this.setHardwareInformation(() => {
        this.updateStates((reachable) => {
          callback(reachable);
        });
      }, hardwareErr => {
        error(hardwareErr);
        this.updateStates((reachable) => {
          callback(reachable);
        });
      });
    });
  }

  public getName(){
    return this.States.label;
  }

  public getVersion(){
    return (this.FirmwareVersion?.majorVersion || 0) + '.' + (this.FirmwareVersion?.minorVersion || 0);
  }

  public getSerialNumber(){
    return this.light.id;
  }

  public getProductId(){
    return this.HardwareInfo?.productId;
  }

  public getVendorName(){
    return this.HardwareInfo?.vendorName;
  }

  public getProductName(){
    return this.HardwareInfo?.productName;
  }

  public hasColors(){
    return this.HardwareInfo?.productFeatures?.color ?? false;
  }

  public hasKelvin(){
    return (this.HardwareInfo?.productFeatures?.temperature_range?.reduce((a, b) => b - a) ?? 0) > 0;
  }

  public getMinKelvin(){
    const min = Math.min(...(this.HardwareInfo?.productFeatures?.temperature_range ?? []));
    return isFinite(min) ? min : 2500;
  }

  public getMaxKelvin(){
    const max = Math.max(...(this.HardwareInfo?.productFeatures?.temperature_range ?? []));
    return isFinite(max) ? max : 9000;
  }

  public getMinColorTemperatur(){
    return Math.floor(Bulb.convertKelvinMirek(this.getMaxKelvin()));
  }

  public getMaxColorTemperatur(){
    return Math.ceil(Bulb.convertKelvinMirek(this.getMinKelvin()));
  }

  async updateStates(callback: (reachable: boolean) => void){
    this.getStates((state) => {
      if (state !== null && state?.color) {
        this.States = state;

        // Don't overwrite Target while a write is pending.
        if (this.Pending.size === 0 && this.FlushTimer === undefined) {
          this.Target = { ...state.color };
          this.TemperatureMode = state.color.saturation === 0;
          this.LastSent = { ...state.color };
        }

        callback(true);
      } else {
        // State was null/invalid but no error – treat as unreachable to be safe.
        callback(false);
      }
    }, () => {
      // Error / timeout: keep last known state, report unreachable.
      callback(false);
    });
  }

  private static getProductInfo(id){
    return LIFX.products.find((x) => x.pid === id);
  }

  async setFirmwareVersion(callback, error){
    this.getFirmwareVersion((version) => {
      this.FirmwareVersion = version;
      callback();
    }, (err) => error('setFirmwareVersion' + err));
  }

  async setHardwareInformation(callback, error){
    this.getHardwareInformation((info) => {
      if (info) {
        this.HardwareInfo = cloneDeep(info);
        this.assignUpgrades();
      }
      callback();
    }, (err) => error('setHardwareInformation' + err));
  }

  getStates(callback, errorFallback){
    this.light.getState((err, value) => {
      if (err) {
        errorFallback(err);
        return;
      }
      callback(value);
    });
  }

  getHardwareInformation(callback, errorFallback){
    this.light.getHardwareVersion((err, value) => {
      if (err) {
        errorFallback(err);
        return;
      }
      callback(value);
    });
  }

  getFirmwareVersion(callback, errorFallback){
    this.light.getFirmwareVersion((err, value) => {
      if (err) {
        errorFallback(err);
        return;
      }
      callback(value);
    });
  }

  private queue(key: WriteKey, value: number){
    this.Target[key] = value;
    this.Pending.add(key);

    if (this.FlushTimer !== undefined) {
      return;
    }

    this.FlushTimer = setTimeout(() => {
      this.FlushTimer = undefined;
      this.flush();
    }, COALESCE_WINDOW_MS);
  }

  // Brightness-only batches keep the current mode.
  private resolveTemperatureMode(){
    const wantsColor = this.Pending.has('hue') || this.Pending.has('saturation');
    const wantsTemperature = this.Pending.has('kelvin');

    if (wantsColor && wantsTemperature) {
      return PREFER_TEMPERATURE_IN_MIXED_WRITE;
    }
    if (wantsTemperature) {
      return true;
    }
    if (wantsColor) {
      return false;
    }
    return this.TemperatureMode;
  }

  private flush(){
    if (this.Pending.size === 0) {
      return;
    }

    const touchedColor = this.Pending.has('hue') || this.Pending.has('saturation') || this.Pending.has('kelvin');

    this.TemperatureMode = this.resolveTemperatureMode();
    this.Pending.clear();

    if (this.TemperatureMode) {
      // Saturation must be 0 or the bulb blends toward the hue and ignores kelvin.
      this.Target.hue = 0;
      this.Target.saturation = 0;
    } else {
      // HAP: reset color temperature to minimum mired on a color write.
      this.Target.kelvin = this.getMaxKelvin();
    }

    if (this.LastSent !== undefined
      && this.LastSent.hue === this.Target.hue
      && this.LastSent.saturation === this.Target.saturation
      && this.LastSent.brightness === this.Target.brightness
      && this.LastSent.kelvin === this.Target.kelvin) {
      return;
    }

    this.LastSent = { ...this.Target };

    const duration = touchedColor ? this.Settings.ColorDuration : this.Settings.BrightnessDuration;
    this.light.color(this.Target.hue, this.Target.saturation, this.Target.brightness, this.Target.kelvin, duration);
  }

  async setOn(value) {
    this.States.power = value;

    if (this.States.power > 0) {
      this.light.on(this.Settings.Duration);
    } else{
      this.light.off(this.Settings.Duration);
    }
  }

  async setBrightness(value: number) {
    this.queue('brightness', value);
  }

  async setHue(value: number){
    this.queue('hue', value);
  }

  async setSaturation(value: number){
    this.queue('saturation', value);
  }

  // value is in mired (from HomeKit), converted to kelvin for the bulb.
  async setKelvin(value: number){
    const kelvin = Math.round(
      Math.min(Math.max(this.getMinKelvin(), Bulb.convertKelvinMirek(value)), this.getMaxKelvin()));
    this.queue('kelvin', kelvin);
  }

  getOn() {
    return this.States.power;
  }

  getBrightness() {
    return this.Target.brightness;
  }

  // In temperature mode, return a display hue derived from the kelvin value.
  // These never reach Target or the bulb, they're for HomeKit's color wheel.
  getHue(){
    const mode = this.Pending.size > 0 ? this.resolveTemperatureMode() : this.TemperatureMode;
    return mode ? this.temperatureAsColor().hue : this.Target.hue;
  }

  getSaturation(){
    const mode = this.Pending.size > 0 ? this.resolveTemperatureMode() : this.TemperatureMode;
    return mode ? this.temperatureAsColor().saturation : this.Target.saturation;
  }

  getColorTemperatur(){
    const mired = Bulb.convertKelvinMirek(this.Target.kelvin);
    return Math.round(Math.min(Math.max(this.getMinColorTemperatur(), mired), this.getMaxColorTemperatur()));
  }

  // Use HAP's lookup when available so values match what Adaptive Lighting expects.
  private temperatureAsColor(): { hue: number; saturation: number }{
    const kelvin = this.Target.kelvin;
    if (this.CachedTemperatureColor && this.CachedTemperatureColor.kelvin === kelvin) {
      return this.CachedTemperatureColor;
    }

    const mired = this.getColorTemperatur();
    const utils = this.hap?.ColorUtils;

    let result: { hue: number; saturation: number };
    if (typeof utils?.colorTemperatureToHueAndSaturation === 'function') {
      result = utils.colorTemperatureToHueAndSaturation(mired);
    } else {
      const fallback = Bulb.convertHomeKitColorTemperatureToHomeKitColor(mired);
      result = { hue: fallback.h, saturation: fallback.s };
    }

    this.CachedTemperatureColor = { kelvin, ...result };
    return result;
  }

  private assignUpgrades(){
    const ProductInfo = Bulb.getProductInfo(this.HardwareInfo?.productId);
    for (const key in ProductInfo?.upgrades) {
      if (Object.prototype.hasOwnProperty.call(ProductInfo?.upgrades, key)) {
        const element = ProductInfo?.upgrades[key];
        if (this.isVersionHigherOrEqual(element)) {
          if (this.HardwareInfo && this.HardwareInfo.productFeatures) {
            this.HardwareInfo.productFeatures = Object.assign(this.HardwareInfo.productFeatures, element.features);
          }
        }
      }
    }
  }

  private isVersionHigherOrEqual(version) {
    return version.major > this.FirmwareVersion?.majorVersion || (version.major === this.FirmwareVersion?.majorVersion && version.minor <= this.FirmwareVersion?.minorVersion);
  }

  private static convertHomeKitColorTemperatureToHomeKitColor(value) {
    const dKelvin = 10000 / value;
    const rgb = [
      dKelvin > 66 ? 351.97690566805693 + 0.114206453784165 * (dKelvin - 55) - 40.25366309332127 * Math.log(dKelvin - 55) : 255,
      dKelvin > 66 ? 325.4494125711974 + 0.07943456536662342 * (dKelvin - 50) - 28.0852963507957 * Math.log(dKelvin - 55) : 104.49216199393888 * Math.log(dKelvin - 2) - 0.44596950469579133 * (dKelvin - 2) - 155.25485562709179,
      dKelvin > 66 ? 255 : 115.67994401066147 * Math.log(dKelvin - 10) + 0.8274096064007395 * (dKelvin - 10) - 254.76935184120902,
    ].map(v => Math.max(0, Math.min(255, v)) / 255);
    const max = Math.max(...rgb);
    const min = Math.min(...rgb);
    let h = 0;
    const d = max - min,
      s = max ? 100 * d / max : 0;

    if (d) {
      switch (max) {
        case rgb[0]: h = (rgb[1] - rgb[2]) / d + (rgb[1] < rgb[2] ? 6 : 0); break;
        case rgb[1]: h = (rgb[2] - rgb[0]) / d + 2; break;
        default: h = (rgb[0] - rgb[1]) / d + 4; break;
      }
      h *= 60;
    }
    return {
      h: Math.round(h),
      s: Math.round(s),
    };
  }

  private static convertKelvinMirek(value){
    return 1000000 / value;
  }

}
