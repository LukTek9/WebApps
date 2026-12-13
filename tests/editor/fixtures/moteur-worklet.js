// AudioWorklet de test (moteur.mjs) : gain fixe de 0,5.
class DemiGain extends AudioWorkletProcessor {
  process([input], [output]) {
    for (let c = 0; c < output.length; c++) { const i = input[c] || input[0], o = output[c]; if (i) for (let k = 0; k < o.length; k++) o[k] = i[k] * 0.5; }
    return true;
  }
}
registerProcessor('moteur-demi-gain', DemiGain);
