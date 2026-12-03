// The Cloud Text-to-Speech Chirp 3: HD speakers available in both ja-JP and en-US.
export const chirpVoices = [
  'Achernar', 'Achird', 'Algenib', 'Algieba', 'Alnilam', 'Aoede', 'Autonoe', 'Callirrhoe',
  'Charon', 'Despina', 'Enceladus', 'Erinome', 'Fenrir', 'Gacrux', 'Iapetus', 'Kore',
  'Laomedeia', 'Leda', 'Orus', 'Puck', 'Pulcherrima', 'Rasalgethi', 'Sadachbia',
  'Sadaltager', 'Schedar', 'Sulafat', 'Umbriel', 'Vindemiatrix', 'Zephyr', 'Zubenelgenubi',
];

export function playbackPreferences(values) {
  const { summaryLanguage, voiceJa, voiceEn } = values ?? {};
  return {
    summaryLanguage: ['ja-JP', 'en-US'].includes(summaryLanguage) ? summaryLanguage : 'auto',
    voiceJa: chirpVoices.includes(voiceJa) ? voiceJa : '',
    voiceEn: chirpVoices.includes(voiceEn) ? voiceEn : '',
  };
}
