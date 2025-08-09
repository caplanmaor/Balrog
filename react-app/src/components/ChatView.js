import React, { useEffect, useRef } from 'react';
import ChatMessage from './ChatMessage';
import { useChatStore } from '../store/chatStore';

const ChatView = () => {
  const { messages, isLoading } = useChatStore();
  const messagesEndRef = useRef(null);

  // Auto-scroll to bottom when new messages arrive
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  return (
    <div className="chat-view">
      <div className="chat-messages">
        {messages.length === 0 ? (
          <div className="chat-empty-state">
            <div className="empty-state-content">
              <div className="empty-state-icon">💬</div>
              <h3>Start a conversation with BALROG</h3>
              <p>Ask about security issues, threat analysis, or any cybersecurity questions.</p>
            </div>
          </div>
        ) : (
          <>
            {messages.map((message) => (
              <ChatMessage key={message.id} message={message} />
            ))}
            {isLoading && (
              <div className="chat-message assistant-message loading">
                <div className="message-avatar">
                  <span className="avatar-content">B</span>
                </div>
                <div className="message-content">
                  <div className="message-header">
                    <span className="message-sender">BALROG</span>
                  </div>
                  <div className="message-text">
                    <div className="typing-indicator">
                      <span></span>
                      <span></span>
                      <span></span>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </>
        )}
        <div ref={messagesEndRef} />
      </div>
    </div>
  );
};

export default ChatView;