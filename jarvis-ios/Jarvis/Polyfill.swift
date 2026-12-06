// Code injecté dans la page Jarvis : remplace la reconnaissance vocale du navigateur
// par celle de l'iPhone (plus fiable, et elle continue en arrière-plan).
enum Polyfill {
    static let js = #"""
(function () {
  var H = window.webkit && window.webkit.messageHandlers;
  if (!H || !H.jarvisSR) return;
  window.__jarvisApp = true;
  var cur = null, seq = 0;
  function NativeSR() { this.continuous = false; this.interimResults = false; this.lang = 'fr-FR'; this.maxAlternatives = 1; this._id = ++seq; }
  NativeSR.prototype.start = function () { cur = this; H.jarvisSR.postMessage({ cmd: 'start', id: this._id, continuous: !!this.continuous, interim: !!this.interimResults, lang: this.lang || 'fr-FR' }); };
  NativeSR.prototype.stop = function () { H.jarvisSR.postMessage({ cmd: 'stop', id: this._id }); };
  NativeSR.prototype.abort = function () { H.jarvisSR.postMessage({ cmd: 'abort', id: this._id }); };
  NativeSR.prototype.addEventListener = function (t, f) { this['on' + t] = f; };
  var all = {};
  var origStart = NativeSR.prototype.start;
  NativeSR.prototype.start = function () { all[this._id] = this; origStart.call(this); };
  window.__jarvisSR = function (ev) {
    var r = all[ev.id]; if (!r) return;
    try {
      if (ev.type === 'start') { r.onstart && r.onstart({}); r.onaudiostart && r.onaudiostart({}); }
      else if (ev.type === 'result') {
        var alts = (ev.alts && ev.alts.length ? ev.alts : ['']).map(function (t) { return { transcript: t, confidence: 0.9 }; });
        alts.isFinal = !!ev.final; alts.item = function (i) { return alts[i]; };
        var results = [alts]; results.item = function (i) { return results[i]; };
        r.onresult && r.onresult({ resultIndex: 0, results: results });
      }
      else if (ev.type === 'error') { r.onerror && r.onerror({ error: ev.error }); }
      else if (ev.type === 'end') { delete all[ev.id]; if (cur === r) cur = null; r.onend && r.onend({}); }
    } catch (e) { console.log(e); }
  };
  window.SpeechRecognition = window.webkitSpeechRecognition = NativeSR;
  window.__jarvisNative = function (msg) { H.jarvisApp && H.jarvisApp.postMessage(msg); };
})();
"""#
}
