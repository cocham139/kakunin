// 伝票の書き起こし(BANWARI 本体の SlipData と同じ形。単体アプリでは保存せず、変換の入出力にだけ使う)
export interface SlipData {
  customer: string;
  place: string;
  work: string;
  startTime: string;
  endTime: string;
  breakHours: string;
  actualHours: string;
  overtimeHours: string;
  workers: { name: string; task: string }[];
  slipNo: string;
  memo: string;
  enteredBy?: string;
  issuer?: 'GLS' | 'SMC' | 'other';
  formTitle?: string;
}
