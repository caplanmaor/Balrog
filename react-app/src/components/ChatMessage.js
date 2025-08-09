import React from 'react';

const ChatMessage = ({ message }) => {
  const { type, content, sender, timestamp } = message;
  
  const formatTime = (timestamp) => {
    const date = new Date(timestamp);
    return date.toLocaleTimeString('en-US', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    });
  };

  const getMessageClass = () => {
    switch (type) {
      case 'user':
        return 'chat-message user-message';
      case 'assistant':
        return 'chat-message assistant-message';
      case 'error':
        return 'chat-message error-message';
      default:
        return 'chat-message';
    }
  };

  const getAvatarContent = () => {
    switch (sender) {
      case 'user':
        return 'U';
      case 'balrog':
        return 'B';
      case 'system':
        return '⚠';
      default:
        return '?';
    }
  };

  return (
    <div className={getMessageClass()}>
      <div className="message-avatar">
        <span className="avatar-content">
          {getAvatarContent()}
        </span>
      </div>
      <div className="message-content">
        <div className="message-header">
          <span className="message-sender">
            {sender === 'balrog' ? 'BALROG' : sender === 'user' ? 'You' : 'System'}
          </span>
          <span className="message-time">
            {formatTime(timestamp)}
          </span>
        </div>
        <div className="message-text">
          {content}
        </div>
      </div>
    </div>
  );
};

export default ChatMessage;