import React from 'react';
import { Power, RotateCw } from 'lucide-react';

const CloseConfirmModal = ({
  isOpen,
  isResetting = false,
  onConfirm,
  onCancel,
}) => {
  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 bg-black/50 backdrop-blur-sm flex items-center justify-center p-4 z-50">
      <div className="bg-white rounded-2xl shadow-2xl max-w-md w-full p-6 text-center border border-slate-200">
        <div className="w-16 h-16 rounded-full bg-red-100 text-red-600 flex items-center justify-center mx-auto mb-4">
          {isResetting ? (
            <RotateCw className="w-8 h-8 animate-spin" />
          ) : (
            <Power className="w-8 h-8" />
          )}
        </div>

        <h3 className="text-xl font-bold text-slate-800 mb-2">
          Are you sure you want to close?
        </h3>
        <p className="text-slate-600 text-sm mb-6">
          {isResetting
            ? 'Resetting the process before closing...'
            : 'Pressing Yes will reset the current process before closing the application.'}
        </p>

        <div className="grid grid-cols-2 gap-3">
          <button
            type="button"
            onClick={onCancel}
            disabled={isResetting}
            className="w-full px-4 py-2.5 border border-slate-300 text-slate-700 hover:bg-slate-50 font-semibold rounded-xl transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          >
            No
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={isResetting}
            className="w-full px-4 py-2.5 bg-red-600 hover:bg-red-700 text-white font-semibold rounded-xl transition-colors flex items-center justify-center gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {isResetting ? (
              <>
                <RotateCw className="w-4 h-4 animate-spin" />
                <span>Resetting...</span>
              </>
            ) : (
              <span>Yes</span>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};

export default CloseConfirmModal;
