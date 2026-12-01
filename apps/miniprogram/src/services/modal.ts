export interface ModalResult {
  confirmed: boolean;
  value: string;
}

export interface ModalOptions {
  /** With `editable`, the text the input starts with. */
  content?: string;
  editable?: boolean;
  placeholder?: string;
  confirmText?: string;
  confirmColor?: string;
}

/** Only passes the fields that are set: wx.showModal fails on an `undefined` field instead of ignoring it. */
export function showModal(title: string, options: ModalOptions = {}): Promise<ModalResult> {
  return new Promise((resolve, reject) => {
    wx.showModal({
      title,
      ...(options.editable ? { editable: true } : {}),
      ...(options.placeholder ? { placeholderText: options.placeholder } : {}),
      ...(options.content ? { content: options.content } : {}),
      ...(options.confirmColor ? { confirmColor: options.confirmColor } : {}),
      confirmText: options.confirmText ?? '确定',
      cancelText: '取消',
      success(result) {
        resolve({ confirmed: result.confirm, value: result.content ?? '' });
      },
      fail(error) { reject(new Error(error.errMsg)); },
    });
  });
}
